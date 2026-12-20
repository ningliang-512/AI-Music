package com.ning.sonic

import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.media3.common.AudioAttributes
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.C
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.ResolvingDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.audio.AudioSink
import androidx.media3.exoplayer.audio.DefaultAudioSink
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.DecoderCounters
import androidx.media3.session.CommandButton
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture
import org.json.JSONObject

/**
 * Sonic 原生播放服务（第一阶段）。
 *
 * 设计取舍：队列与切歌逻辑仍在 Web UI 的 JS 层（player.js），原生层只负责
 * 「当前一首」的可靠播放——后台/锁屏/通知栏/蓝牙耳机、音频焦点、耳机拔出暂停。
 * 原因：QQ 等音源的播放地址是点播时实时签发的临时地址（几分钟失效），
 * 把整个队列的 URL 提前交给原生层必然过期；逐首 resolve 后再 load 才正确。
 *
 * 通知栏的上一首/下一首通过自定义 SessionCommand 回调到 Activity，
 * 再转发给 JS 的 next()/prev()。播放/暂停/进度拖动由 MediaSession 原生处理。
 */
@UnstableApi
class PlaybackService : MediaSessionService() {

    private var mediaSession: MediaSession? = null

    /** EQ 均衡器（0.18.0）：服务持有，Activity 销毁不释放。 */
    private var eqController: EqualizerController? = null

    /* ---- 0.20 日常体验：音量单写入点 + 睡眠定时状态机（服务持有）----
     * 播放器实际音量只允许 applyVolume() 写：final = userBase × fade。
     * JS/load 只传用户基值（静音=0），渐弱系数只由睡眠状态机改，
     * 渐弱中切歌/拖音量/取消静音都只是改基值，不覆盖渐弱（P0-2）。 */
    private val handler = Handler(Looper.getMainLooper())
    private var playerRef: ExoPlayer? = null
    private var userBase = 0.8f
    private var fade = 1f
    private var fadeRampFrom = 1f
    private var fadeRampStartMs = 0L
    private var fadeRampDurMs = 0L
    private var sleepMode = "off" // off|timer|endTrack|endQueue
    private var sleepDeadlineMs = 0L
    private var stopLatch = false
    private var ctxRepeat = "off"
    private var ctxIsLast = false
    private var ctxShuffle = false
    private var lastLayoutKey = ""
    private var lastVolumeLogFade = -1f

    /* ---- 0.23 播放统计采集：onIsPlayingChanged + 单调时钟墙钟累计 ---- */
    private var statsStore: PlayStatsStore? = null
    private var statsSegmentStartMs = 0L // elapsedRealtime，0=不在播放段内
    @Volatile private var statsPlaying = false // 桥线程读此标志，不直访 player（线程检查）
    private val statsLock = Any()

    private val sleepTick = object : Runnable {
        override fun run() {
            tickSleep()
            val active = sleepMode != "off" || fadeRampDurMs > 0
            handler.postDelayed(this, if (active) 250L else 1000L)
        }
    }

    override fun onCreate() {
        super.onCreate()

        // 数据源层：插件源取链的自定义请求头（如 B站 Referer）按 URL 注入；
        // DefaultDataSource 同时支持 http 与本地曲库的 content:// URI。
        // 0.38 播放流守卫数据源：逐跳私网检查+禁降级（替代 DefaultHttpDataSource）
        val httpFactory = GuardedHttpDataSource.Factory { currentAllowPrivate }
        val upstreamFactory = DefaultDataSource.Factory(this, httpFactory)
        val resolvingFactory = ResolvingDataSource.Factory(upstreamFactory) { dataSpec ->
            val headers = streamHeaders[dataSpec.uri.toString()]
            if (headers.isNullOrEmpty()) {
                dataSpec
            } else {
                dataSpec.withAdditionalHeaders(headers)
            }
        }

        // 播放丝滑（0.12）：音乐是 CBR 流式，默认 LoadControl 起播要攒 2.5s、
        // 重缓冲 5s，对切歌出声太保守。起播 1s、重缓冲 2.5s、最小缓冲 5s、
        // 最大缓冲 30s：切歌快，弱网时靠 30s 上限多攒、5s 最小缓冲不频繁卡。
        // 代价：极弱网下重缓冲次数可能略增，但单次等待更短。
        val loadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(
                /* minBufferMs = */ 5_000,
                /* maxBufferMs = */ 30_000,
                /* bufferForPlaybackMs = */ 1_000,
                /* bufferForPlaybackAfterRebufferMs = */ 2_500,
            )
            .build()

        // 0.28 响度均衡：自定义处理链（用户处理器在倍速 Sonic 之前）。
        // 关闭时处理器 isActive=false 直通，不影响 offload/passthrough。
        val loudness = LoudnessProcessor(this)
        loudnessProcessor = loudness
        val renderersFactory = object : DefaultRenderersFactory(this) {
            override fun buildAudioSink(
                context: android.content.Context,
                enableFloatOutput: Boolean,
                enableAudioTrackPlaybackParams: Boolean
            ): AudioSink = DefaultAudioSink.Builder(context)
                .setEnableFloatOutput(enableFloatOutput)
                .setEnableAudioTrackPlaybackParams(enableAudioTrackPlaybackParams)
                .setAudioProcessors(arrayOf(loudness))
                .build()
        }

        val player = ExoPlayer.Builder(this)
            .setRenderersFactory(renderersFactory)
            .setLoadControl(loadControl)
            .setMediaSourceFactory(DefaultMediaSourceFactory(resolvingFactory))
            .setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(C.USAGE_MEDIA)
                    .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                    .build(),
                /* handleAudioFocus = */ true
            )
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .build()

        val prevButton = CommandButton.Builder(CommandButton.ICON_PREVIOUS)
            .setSessionCommand(SessionCommand(ACTION_PREV, Bundle.EMPTY))
            .setDisplayName("上一首")
            .build()
        val nextButton = CommandButton.Builder(CommandButton.ICON_NEXT)
            .setSessionCommand(SessionCommand(ACTION_NEXT, Bundle.EMPTY))
            .setDisplayName("下一首")
            .build()

        // 0.18 EQ-01：主动生成 audio session 并设给播放器，EQ 在播放前即可
        // 创建（频段/范围/控制权立即可读，UI 不必等出声）。生成/设置失败
        // 不阻断播放：退回监听 onAudioSessionIdChanged 后再挂。
        val eq = EqualizerController(this)
        eqController = eq
        activeEqController = eq
        activeService = this
        try {
            val am = getSystemService(AUDIO_SERVICE) as? AudioManager
            val generated = am?.generateAudioSessionId() ?: 0
            if (generated > 0) {
                player.setAudioSessionId(generated)
                Log.i(TAG, "eq session generated=$generated readback=${player.audioSessionId}")
                eq.attach(player.audioSessionId)
            } else {
                Log.w(TAG, "eq generateAudioSessionId returned $generated, waiting for session event")
            }
        } catch (e: Exception) {
            Log.e(TAG, "eq session setup failed, waiting for session event: ${e.message}")
        }

        // 0.16 音频诊断：记录实际音频解码器名（诊断页如实展示，读不到为空）
        player.addAnalyticsListener(object : AnalyticsListener {
            override fun onAudioDecoderInitialized(
                eventTime: AnalyticsListener.EventTime,
                decoderName: String,
                initializedTimestampMs: Long,
                initializationDurationMs: Long
            ) {
                audioDecoderName = decoderName
            }

            // 0.18：audio session 变化时 EQ 重挂并重套配置（蓝牙断连暂停
            // 不触发 session 变化，不重建 EQ）
            override fun onAudioUnderrun(
                eventTime: AnalyticsListener.EventTime,
                bufferSize: Int,
                bufferSizeMs: Long,
                elapsedSinceLastFeedMs: Long
            ) {
                loudnessProcessor?.let { it.underruns++ }
                Log.w(TAG, "audio underrun bufferMs=$bufferSizeMs sinceFeedMs=$elapsedSinceLastFeedMs")
            }

            override fun onAudioSessionIdChanged(
                eventTime: AnalyticsListener.EventTime,
                audioSessionId: Int
            ) {
                eqController?.onSessionChanged(audioSessionId)
            }
        })

        playerRef = player
        statsStore = PlayStatsStore(this)
        restoreDailyState(player)
        player.addListener(object : androidx.media3.common.Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == androidx.media3.common.Player.STATE_ENDED) {
                    // P0-1：播完当前曲/队列在原生侧先锁存，JS 自动切歌随后被双保险拦下
                    if (stopsAtTrackEnd() || (sleepMode == "timer" &&
                            sleepDeadlineMs in 1..System.currentTimeMillis())
                    ) {
                        triggerSleepStop("ended")
                    }
                }
            }
            override fun onIsPlayingChanged(isPlaying: Boolean) {
                // 0.23 统计：播放段开始/结束（单调时钟，倍速不放大时长）
                statsPlaying = isPlaying
                if (isPlaying) startStatsSegment() else flushStatsSegment("pause")
                // 通知栏/耳机手动恢复播放：清锁存并恢复音量（JS 自动路径不走这里清锁存，
                // 自动 load 被 consumeAutoplay 拦、repeat-one 由 JS 查状态拦）
                if (isPlaying && stopLatch && sleepMode == "off") {
                    // 仅当确实在出声且非自动载入时恢复；自动载入已被 playWhenReady=false 拦住
                    Log.i(TAG, "sleep latch cleared by external play")
                    stopLatch = false
                    fade = 1f
                    applyVolume("external-play")
                    persistDailyState()
                }
            }
        })
        registerEqRouteCallback()
        handler.post(sleepTick)

        // 0.43 F2：点击媒体卡片/通知回 Aoi
        val sessionIntent = android.app.PendingIntent.getActivity(
            this, 0,
            android.content.Intent(this, MainActivity::class.java)
                .addFlags(android.content.Intent.FLAG_ACTIVITY_SINGLE_TOP),
            android.app.PendingIntent.FLAG_UPDATE_CURRENT or android.app.PendingIntent.FLAG_IMMUTABLE)
        mediaSession = MediaSession.Builder(this, player)
            .setSessionActivity(sessionIntent)
            .setCallback(SessionCallback())
            .setCustomLayout(customLayout())
            .build()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? =
        mediaSession

    override fun onTaskRemoved(rootIntent: android.content.Intent?) {
        val player = mediaSession?.player
        if (player == null || player.mediaItemCount == 0 || !player.playWhenReady) {
            stopSelf()
        }
        // 正在播放时保留前台服务：划掉最近任务不中断音乐，通知栏可暂停/关闭。
    }

    // 0.26 设备独立 EQ：路由监听跟随服务生命周期，400ms 防抖后按预计路由切套
    private var eqRouteCallback: AudioDeviceCallback? = null
    private val eqRouteCheck = Runnable {
        val r = OutputDeviceResolver.expectedRoute(this) ?: return@Runnable // API<33 手动
        eqController?.onRouteChanged(r.key, r.label, r.confidence, r.unstable)
    }
    private fun registerEqRouteCallback() {
        val am = getSystemService(AUDIO_SERVICE) as? AudioManager ?: return
        val cb = object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(d: Array<out AudioDeviceInfo>) { scheduleEqRoute() }
            override fun onAudioDevicesRemoved(d: Array<out AudioDeviceInfo>) { scheduleEqRoute() }
        }
        eqRouteCallback = cb; am.registerAudioDeviceCallback(cb, handler); scheduleEqRoute()
    }
    private fun scheduleEqRoute() { handler.removeCallbacks(eqRouteCheck); handler.postDelayed(eqRouteCheck, 400) }

    override fun onDestroy() {
        eqRouteCallback?.let { (getSystemService(AUDIO_SERVICE) as? AudioManager)?.unregisterAudioDeviceCallback(it) }
        handler.removeCallbacks(eqRouteCheck)
        flushStatsSegment("destroy")
        handler.removeCallbacks(sleepTick)
        if (activeService === this) activeService = null
        playerRef = null
        streamHeaders.clear()
        audioDecoderName = ""
        // 0.18：先释放 EQ 再释放播放器（EQ 挂在播放器 session 上）
        eqController?.release()
        eqController = null
        activeEqController = null
        mediaSession?.run {
            player.release()
            release()
        }
        mediaSession = null
        super.onDestroy()
    }

    private inner class SessionCallback : MediaSession.Callback {

        override fun onConnect(
            session: MediaSession,
            controller: MediaSession.ControllerInfo
        ): MediaSession.ConnectionResult {
            val sessionCommands = MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS
                .buildUpon()
                .add(SessionCommand(ACTION_PREV, Bundle.EMPTY))
                .add(SessionCommand(ACTION_NEXT, Bundle.EMPTY))
                .add(SessionCommand(ACTION_SLEEP_CANCEL, Bundle.EMPTY))
                .build()
            return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                .setAvailableSessionCommands(sessionCommands)
                .build()
        }

        override fun onCustomCommand(
            session: MediaSession,
            controller: MediaSession.ControllerInfo,
            customCommand: SessionCommand,
            args: Bundle
        ): ListenableFuture<SessionResult> {
            when (customCommand.customAction) {
                ACTION_PREV -> commandListener?.invoke("prev")
                ACTION_NEXT -> commandListener?.invoke("next")
                ACTION_SLEEP_CANCEL -> {
                    cancelSleep()
                    commandListener?.invoke("sleepCancelled")
                }
            }
            return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
        }
    }


    /* ---------------- 0.20 音量单写入点 / 睡眠状态机 ---------------- */

    private fun dailyPrefs() = getSharedPreferences("sonic_daily", MODE_PRIVATE)

    private fun restoreDailyState(player: ExoPlayer) {
        val prefs = dailyPrefs()
        userBase = prefs.getFloat("userBase", pendingUserBase ?: 0.8f).coerceIn(0f, 1f)
        pendingUserBase?.let { userBase = it.coerceIn(0f, 1f) }
        sleepMode = prefs.getString("sleepMode", "off") ?: "off"
        sleepDeadlineMs = prefs.getLong("sleepDeadlineMs", 0L)
        stopLatch = prefs.getBoolean("stopLatch", false)
        val now = System.currentTimeMillis()
        if (sleepMode == "timer" && sleepDeadlineMs in 1..now) {
            // 截止已过（进程被杀期间到期）：恢复即锁存，不自动出声，手动播放才清
            Log.i(TAG, "sleep deadline passed while dead, latch on restore")
            sleepMode = "off"
            sleepDeadlineMs = 0L
            stopLatch = true
        }
        fade = if (stopLatch) 0f else 1f
        applyVolume("restore")
        persistDailyState()
        Log.i(TAG, "daily restored mode=$sleepMode deadline=$sleepDeadlineMs latch=$stopLatch base=$userBase")
    }

    private fun persistDailyState() {
        dailyPrefs().edit()
            .putFloat("userBase", userBase)
            .putString("sleepMode", sleepMode)
            .putLong("sleepDeadlineMs", sleepDeadlineMs)
            .putBoolean("stopLatch", stopLatch)
            .apply()
    }

    /** 唯一音量写入点：final = userBase × fade。其它任何地方不得写 player.volume。 */
    private fun applyVolume(reason: String) {
        val p = playerRef ?: return
        val finalV = (userBase.coerceIn(0f, 1f) * fade.coerceIn(0f, 1f))
        p.volume = finalV
        if (kotlin.math.abs(fade - lastVolumeLogFade) > 0.04f || reason != "tick") {
            lastVolumeLogFade = fade
            Log.i(TAG, "volume[$reason] base=$userBase fade=$fade final=$finalV mode=$sleepMode latch=$stopLatch")
        }
    }

    fun setUserVolume(base: Float) {
        userBase = base.coerceIn(0f, 1f)
        persistDailyState()
        applyVolume("setUserVolume")
    }

    private fun stopsAtTrackEnd(): Boolean = when (sleepMode) {
        "endTrack" -> true
        // 播完队列 = 当前顺序末首且 repeat off；repeat all/one 永不结束，shuffle 按队列顺序末首
        "endQueue" -> ctxRepeat == "off" && ctxIsLast
        else -> false
    }

    private fun fadeFactor(remainingSecs: Double): Float = when {
        remainingSecs >= SLEEP_FADE_SECS -> 1f
        remainingSecs <= 0 -> 0f
        else -> (remainingSecs / SLEEP_FADE_SECS).toFloat()
    }

    private fun tickSleep() {
        // 0.23 统计：播放中每约 5s 落盘一段，进程被杀最多丢 5s、统计页近实时
        if (statsSegmentStartMs > 0 &&
            PlayStatsStore.monoNow() - statsSegmentStartMs >= 5000L
        ) {
            flushStatsSegment("tick")
            if (playerRef?.isPlaying == true) startStatsSegment()
        }
        val now = System.currentTimeMillis()
        var newFade = fade
        when {
            stopLatch -> newFade = 0f
            sleepMode == "timer" && sleepDeadlineMs > 0 -> {
                val remainingMs = sleepDeadlineMs - now
                if (remainingMs <= 0) {
                    triggerSleepStop("timer")
                    return
                }
                newFade = fadeFactor(remainingMs / 1000.0)
            }
            stopsAtTrackEnd() -> {
                val p = playerRef
                if (p != null && p.playWhenReady && p.duration > 0) {
                    val speed = p.playbackParameters.speed.coerceAtLeast(0.1f)
                    val remainingWall = (p.duration - p.currentPosition) / 1000.0 / speed
                    newFade = fadeFactor(remainingWall)
                }
            }
            fadeRampDurMs > 0 -> {
                val t = (now - fadeRampStartMs).toFloat() / fadeRampDurMs
                if (t >= 1f) {
                    newFade = 1f
                    fadeRampDurMs = 0L
                } else {
                    newFade = fadeRampFrom + (1f - fadeRampFrom) * t
                }
            }
            else -> newFade = 1f
        }
        if (kotlin.math.abs(newFade - fade) > 0.001f) {
            fade = newFade
            applyVolume("tick")
        }
        updateCustomLayout()
    }

    private fun triggerSleepStop(reason: String) {
        if (stopLatch && sleepMode == "off") return
        Log.i(TAG, "sleep stop trigger reason=$reason mode=$sleepMode")
        stopLatch = true
        sleepMode = "off"
        sleepDeadlineMs = 0L
        fade = 0f
        fadeRampDurMs = 0L
        applyVolume("sleepStop")
        playerRef?.pause()
        persistDailyState()
        updateCustomLayout()
        commandListener?.invoke("sleepStopped")
    }

    fun setSleep(mode: String, minutes: Int, repeat: String, isLast: Boolean, shuffle: Boolean): JSONObject {
        ctxRepeat = repeat; ctxIsLast = isLast; ctxShuffle = shuffle
        when (mode) {
            "timer" -> {
                sleepMode = "timer"
                sleepDeadlineMs = System.currentTimeMillis() + minutes.coerceIn(1, 24 * 60) * 60_000L
                stopLatch = false
                fadeRampDurMs = 0L
                if (fade < 1f) startFadeRampUp()
            }
            "endTrack", "endQueue" -> {
                sleepMode = mode
                sleepDeadlineMs = 0L
                stopLatch = false
                fadeRampDurMs = 0L
            }
            else -> return cancelSleep()
        }
        persistDailyState()
        updateCustomLayout()
        Log.i(TAG, "sleep set mode=$sleepMode deadline=$sleepDeadlineMs repeat=$ctxRepeat isLast=$ctxIsLast shuffle=$ctxShuffle")
        return sleepStateJson()
    }

    fun updateSleepContext(repeat: String, isLast: Boolean, shuffle: Boolean) {
        ctxRepeat = repeat; ctxIsLast = isLast; ctxShuffle = shuffle
    }

    fun extendSleep(minutes: Int): JSONObject {
        if (sleepMode == "timer" && sleepDeadlineMs > 0) {
            sleepDeadlineMs += minutes.coerceIn(1, 24 * 60) * 60_000L
            stopLatch = false
            if (fade < 1f) startFadeRampUp()
            persistDailyState()
            updateCustomLayout()
            Log.i(TAG, "sleep extended deadline=$sleepDeadlineMs")
        }
        return sleepStateJson()
    }

    private fun startFadeRampUp() {
        fadeRampFrom = fade
        fadeRampStartMs = System.currentTimeMillis()
        fadeRampDurMs = 1500L
    }

    fun cancelSleep(): JSONObject {
        sleepMode = "off"
        sleepDeadlineMs = 0L
        stopLatch = false
        if (fade < 1f) startFadeRampUp() // 取消渐弱时平滑恢复，不跳变
        persistDailyState()
        updateCustomLayout()
        Log.i(TAG, "sleep cancelled fade=$fade")
        return sleepStateJson()
    }

    /** 手动播放/手动选曲清锁存（JS 手动路径调用）；暂停态恢复音量无跳变可闻。 */
    fun clearStopLatch() {
        if (!stopLatch) return
        stopLatch = false
        fade = 1f
        fadeRampDurMs = 0L
        applyVolume("clearLatch")
        persistDailyState()
        Log.i(TAG, "sleep latch cleared manually")
    }

    /**
     * load 时判定自动播放是否被锁存拦下（P0-1 原生侧）。
     * auto=true 且锁存 -> 拦（playWhenReady=false）；手动 load -> 清锁存放行。
     */
    fun consumeAutoplayBlocked(auto: Boolean): Boolean {
        if (!stopLatch) return false
        if (auto) {
            Log.i(TAG, "sleep latch blocks autoplay load")
            return true
        }
        clearStopLatch()
        return false
    }

    fun sleepStateJson(): JSONObject {
        val now = System.currentTimeMillis()
        return JSONObject()
            .put("supported", true)
            .put("mode", sleepMode)
            .put("deadlineMs", sleepDeadlineMs)
            .put("remainingMs", if (sleepMode == "timer") maxOf(0L, sleepDeadlineMs - now) else 0L)
            .put("latch", stopLatch)
            .put("fade", fade.toDouble())
            .put("userBase", userBase.toDouble())
            .put("finalVolume", (userBase * fade).toDouble())
            .put("repeat", ctxRepeat)
            .put("isLast", ctxIsLast)
            .put("shuffle", ctxShuffle)
    }

    /** 通知栏自定义布局：上一首/下一首 + 睡眠取消（剩余时间写进按钮名）。 */
    private fun customLayout(): List<CommandButton> {
        val prevButton = CommandButton.Builder(CommandButton.ICON_PREVIOUS)
            .setSessionCommand(SessionCommand(ACTION_PREV, Bundle.EMPTY))
            .setDisplayName("上一首")
            .build()
        val nextButton = CommandButton.Builder(CommandButton.ICON_NEXT)
            .setSessionCommand(SessionCommand(ACTION_NEXT, Bundle.EMPTY))
            .setDisplayName("下一首")
            .build()
        if (sleepMode == "off") return listOf(prevButton, nextButton)
        val label = if (sleepMode == "timer") {
            val mins = ((sleepDeadlineMs - System.currentTimeMillis()).coerceAtLeast(0L) + 59_999L) / 60_000L
            "取消睡眠定时（剩${mins}分钟）"
        } else {
            "取消睡眠定时（播完停止）"
        }
        val sleepButton = CommandButton.Builder(CommandButton.ICON_STOP)
            .setSessionCommand(SessionCommand(ACTION_SLEEP_CANCEL, Bundle.EMPTY))
            .setDisplayName(label)
            .build()
        return listOf(prevButton, nextButton, sleepButton)
    }

    private fun updateCustomLayout() {
        val key = if (sleepMode == "timer") {
            "timer-${(sleepDeadlineMs - System.currentTimeMillis()) / 60_000L}"
        } else sleepMode
        if (key == lastLayoutKey) return
        lastLayoutKey = key
        try {
            mediaSession?.setCustomLayout(customLayout())
        } catch (e: Exception) {
            Log.w(TAG, "setCustomLayout failed: ${e.message}")
        }
    }

    /* ---------------- 0.23 播放统计采集 ---------------- */

    fun startStatsSegment() {
        synchronized(statsLock) {
            if (statsSegmentStartMs == 0L) statsSegmentStartMs = PlayStatsStore.monoNow()
        }
    }

    /** 把当前播放段时长写入当前事件；无事件（旧版/未 begin）时静默丢弃。 */
    fun flushStatsSegment(reason: String) {
        val start: Long
        synchronized(statsLock) {
            start = statsSegmentStartMs
            if (start == 0L) return
            statsSegmentStartMs = 0L
        }
        val delta = PlayStatsStore.monoNow() - start
        if (delta <= 0) return
        val id = PlayStatsStore.currentEventId(this)
        if (id <= 0) return
        try {
            val total = (statsStore ?: PlayStatsStore(this).also { statsStore = it })
                .addListened(id, delta)
            Log.i(TAG, "stats flush[$reason] id=$id deltaMs=$delta totalMs=$total")
        } catch (e: Exception) {
            Log.w(TAG, "stats flush failed: ${e.message}")
        }
    }

    /** JS begin 新事件后调用：若正在出声，立即开新段（旧段已在 begin 前 flush）。 */
    fun onStatsEventBegan() {
        synchronized(statsLock) { statsSegmentStartMs = 0L }
        if (statsPlaying) startStatsSegment()
    }

    companion object {
        private const val TAG = "Sonic"
        const val ACTION_PREV = "com.ning.sonic.PREV"
        const val ACTION_NEXT = "com.ning.sonic.NEXT"
        const val ACTION_SLEEP_CANCEL = "com.ning.sonic.SLEEP_CANCEL"
        private const val SLEEP_FADE_SECS = 12.0

        /** 0.20 服务实例通道（音量/睡眠桥方法经此访问；未启动时为 null）。 */
        @Volatile
        var activeService: PlaybackService? = null

        /** 服务未启动时暂存的用户基值，onCreate 时套用。 */
        @Volatile
        var pendingUserBase: Float? = null

        fun setUserVolume(base: Float) {
            val svc = activeService
            if (svc != null) svc.setUserVolume(base) else pendingUserBase = base
        }

        /**
         * 0.18 EQ 控制器通道：服务持有实例，MainActivity 桥方法经此访问。
         * 服务未启动时为 null，桥返回 supported=false（播放不受影响）。
         */
        @Volatile
        var activeEqController: EqualizerController? = null

        /** 0.28 响度处理器通道（服务持有，桥方法经此访问）。 */
        @Volatile
        var loudnessProcessor: LoudnessProcessor? = null

        /**
         * 通知栏上一首/下一首的转发通道。Activity 存活时注册；
         * 进程被杀后 JS 队列已不存在，此时切歌无操作（播放/暂停仍可用）。
         */
        @Volatile
        var commandListener: ((String) -> Unit)? = null

        /** 0.16 实际音频解码器名（AnalyticsListener 记录，诊断页读取）。 */
        @Volatile
        var audioDecoderName: String = ""

        /**
         * 插件取链请求头（URL -> headers），MainActivity.load 时写入。
         * 0.16.1 生命周期：只保留当前曲（新 load 清掉旧曲条目，当前曲重定向
         * 仍可注入）、上限 8 条、30 分钟 TTL，停止/服务销毁时清空，不再无限增长。
         */
        val streamHeaders = java.util.concurrent.ConcurrentHashMap<String, Map<String, String>>()

        /** 0.38 当前曲插件「允许局域网」设置，load 时写入，守卫数据源读取。 */
        @Volatile var currentAllowPrivate: Boolean = false
        private val streamHeaderTimes = java.util.concurrent.ConcurrentHashMap<String, Long>()
        private const val STREAM_HEADERS_MAX = 8
        private const val STREAM_HEADERS_TTL_MS = 30 * 60_000L

        fun putStreamHeaders(url: String, headers: Map<String, String>) {
            val now = System.currentTimeMillis()
            streamHeaderTimes.entries.removeIf { now - it.value > STREAM_HEADERS_TTL_MS }
            streamHeaders.keys.retainAll(streamHeaderTimes.keys + url)
            // 切歌：旧曲请求头不再需要，只留当前曲
            streamHeaders.keys.removeIf { it != url }
            streamHeaderTimes.keys.removeIf { it != url }
            streamHeaders[url] = headers
            streamHeaderTimes[url] = now
            while (streamHeaders.size > STREAM_HEADERS_MAX) {
                val oldest = streamHeaderTimes.entries.minByOrNull { it.value } ?: break
                streamHeaders.remove(oldest.key)
                streamHeaderTimes.remove(oldest.key)
            }
        }

        fun clearStreamHeaders() {
            streamHeaders.clear()
            streamHeaderTimes.clear()
        }
    }
}
