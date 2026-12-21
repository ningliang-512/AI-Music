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
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.Player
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
import org.json.JSONArray
import org.json.JSONObject

/**
 * Sonic 原生播放服务（第一阶段）。
 *
 * 0.46 命令式队列协议：Service 持有队列条目表与播放位置唯一权威
 * （NativeQueue），JS 只发增量命令（入队/移除/移动/设当前/换模式）并按
 * 回传状态渲染，不再整份快照提交。ENDED 与通知栏/锁屏上一首下一首在
 * Activity/WebView 不存在时由 Service 自行规划并经 NativeResolver 逐首
 * 取链（四内置源）；播放地址仍是点播时实时签发，不提前囤 URL。
 * 插件/LX/本地等原生不支持源：JS 存活时委托 JS 取链/跨源 fallback，
 * JS 不存在时跳过或停（lastDegradation 如实记录），不崩溃不误报。
 * 播放/暂停/进度拖动由 MediaSession 原生处理。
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
    /* ---- 0.48 DNA 第 1 步：终止原因判定状态（StatsEndReason 纯逻辑）---- */
    @Volatile private var pauseStartedMonoMs = 0L // onIsPlayingChanged(false) 打点，恢复清零
    @Volatile private var pendingEndReason: String? = null // 先行原因（如委托换源中的 error_skip）
    @Volatile private var endedPositionMs = 0L // STATE_ENDED 时的 duration，finalize 位置用
    private var forwardSeekMs = 0L // 本事件前向 seek 累计（只日志标注，不加列）
    private var forwardSeekLogged = false

    /* ---- 0.46 命令式队列 + Service 自动切歌 ---- */
    private val nativeQueue = NativeQueue()
    private val queueLock = Any()
    private val resolveExecutor = java.util.concurrent.Executors.newSingleThreadExecutor { r ->
        Thread(r, "sonic-native-resolve").apply { isDaemon = true }
    }
    @Volatile private var advanceToken = 0L
    @Volatile private var cachedHasItem = false
    @Volatile private var cachedPlaying = false
    @Volatile private var cachedMediaId = ""
    @Volatile private var cachedPositionMs = 0L
    @Volatile private var cachedDurationMs = 0L
    @Volatile private var lastQueueError = ""
    @Volatile private var lastDegradation = ""
    @Volatile private var pendingStatsEntry: QueueEntry? = null
    private var consecutiveNativeFailures = 0

    private data class CurrentLoad(
        val entryId: String, val source: String, val sourceId: String,
        val altUrls: List<String>, val altIndex: Int, val retryCap: Int,
        val qualityLabel: String, val headers: Map<String, String>,
        val expectedDurationSec: Double, val access: String?, val loadId: Long,
    )
    @Volatile private var currentLoad: CurrentLoad? = null
    private var loadCounter = 0L
    private var integrityPlayCheckedLoadId = -1L
    private var integrityEndedCheckedLoadId = -1L
    private var errorHandledLoadId = -1L

    private data class AdvanceChain(
        val plan: AdvancePlan, val pos: Int, val auto: Boolean,
        val direction: String, val token: Long,
    )
    @Volatile private var activeChain: AdvanceChain? = null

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
        // 0.48：孤儿事件回填 unknown（进程被杀未 finalize 的非当前事件）
        try {
            statsStore?.backfillUnknown(PlayStatsStore.currentEventId(this))
        } catch (e: Exception) {
            Log.w(TAG, "stats backfill onCreate failed: ${e.message}")
        }
        restoreNativeQueue()
        restoreDailyState(player)
        player.addListener(object : androidx.media3.common.Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_ENDED) {
                    cachedPlaying = false
                    endedPositionMs = playerRef?.duration?.takeIf { it > 0 } ?: cachedDurationMs
                    // 睡眠优先于单曲循环与完整性换源（Service 状态机权威）
                    if (stopsAtTrackEnd() || (sleepMode == "timer" &&
                            sleepDeadlineMs in 1..System.currentTimeMillis())
                    ) {
                        triggerSleepStop("ended")
                        return
                    }
                    // 0.46 完整性原生路径：试听/截断确认绝不以 ended 触发
                    // 自动下一首，先走失败路径（委托 JS 换源保留 entryId，
                    // 或无 JS 时跳过），不按正常播完误报。
                    if (checkIntegrity(ended = true)) return
                    // 0.46 Service 自动切歌：Activity/WebView 不存在也可用
                    requestAdvance("next", auto = true)
                }
            }
            override fun onPlayerError(error: PlaybackException) {
                handleNativePlayerError(error)
            }
            override fun onPositionDiscontinuity(
                oldPosition: Player.PositionInfo,
                newPosition: Player.PositionInfo,
                reason: Int,
            ) {
                // 0.48：前向 seek 累计超 10% 只日志标注，不加列（结论见 CHANGELOG）
                if (reason != Player.DISCONTINUITY_REASON_SEEK) return
                val delta = newPosition.positionMs - oldPosition.positionMs
                if (delta <= 0) return
                forwardSeekMs += delta
                val durationMs = cachedDurationMs.takeIf { it > 0 }
                    ?: playerRef?.duration?.takeIf { it > 0 } ?: 0L
                if (!forwardSeekLogged &&
                    StatsEndReason.forwardSeekExceeds(forwardSeekMs, durationMs)
                ) {
                    forwardSeekLogged = true
                    Log.i(TAG, "stats seek-forward id=${PlayStatsStore.currentEventId(this@PlaybackService)} " +
                        "seekMs=$forwardSeekMs durationMs=$durationMs")
                }
            }
            override fun onIsPlayingChanged(isPlaying: Boolean) {
                cachedPlaying = isPlaying
                // 0.48 interrupted 判定：暂停打点（单调时钟），恢复清零
                if (isPlaying) pauseStartedMonoMs = 0L
                else if (pauseStartedMonoMs == 0L) pauseStartedMonoMs = PlayStatsStore.monoNow()
                if (isPlaying) {
                    consecutiveNativeFailures = 0
                    pendingStatsEntry?.let { entry ->
                        pendingStatsEntry = null
                        // JS 存活时由 JS recordPlaying 记历史+统计；不存在时
                        // 原生记统计事件（历史列表重开对齐当前曲时补记）。
                        if (commandListener == null) beginNativeStats(entry)
                        notifyJs(JSONObject()
                            .put("type", "nativeTransition").put("phase", "playing")
                            .put("entryId", entry.entryId)
                            .put("index", synchronized(queueLock) { nativeQueue.currentIndex })
                            .put("queueRev", synchronized(queueLock) { nativeQueue.revision }))
                    }
                }
                // 0.23 统计：播放段开始/结束（单调时钟，倍速不放大时长）
                statsPlaying = isPlaying
                if (isPlaying) {
                    startStatsSegment()
                    scheduleResumeStatsBegin()
                } else flushStatsSegment("pause")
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
        // 0.46 标准 skip 命令（锁屏/蓝牙/耳机）拦截到原生队列规划：
        // 单曲 timeline 本无下一首，ForwardingPlayer 宣告命令可用并转发
        mediaSession = MediaSession.Builder(this, QueueForwardingPlayer(player))
            .setSessionActivity(sessionIntent)
            .setCallback(SessionCallback())
            .setCustomLayout(customLayout())
            .build()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? =
        mediaSession

    override fun onTaskRemoved(rootIntent: android.content.Intent?) {
        val player = mediaSession?.player
        if (activeChain == null &&
            (player == null || player.mediaItemCount == 0 || !player.playWhenReady)
        ) {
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
        // 0.48：服务销毁未 finalize 的当前事件写 unknown（能写则写）
        finalizeCurrentEvent(StatsEndReason.UNKNOWN)
        handler.removeCallbacks(sleepTick)
        advanceToken++
        activeChain = null
        resolveExecutor.shutdownNow()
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

    /** 标准上一首/下一首命令转发到命令式队列（通知栏自定义按钮同路径）。 */
    private inner class QueueForwardingPlayer(player: Player) : ForwardingPlayer(player) {
        override fun getAvailableCommands(): Player.Commands =
            Player.Commands.Builder()
                .addAll(super.getAvailableCommands())
                .add(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
                .add(Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
                .add(Player.COMMAND_SEEK_TO_NEXT)
                .add(Player.COMMAND_SEEK_TO_PREVIOUS)
                .build()

        override fun seekToNextMediaItem() = requestAdvance("next", auto = false)
        override fun seekToNextWindow() = requestAdvance("next", auto = false)
        override fun seekToNext() = requestAdvance("next", auto = false)
        override fun seekToPreviousMediaItem() = requestAdvance("prev", auto = false)
        override fun seekToPreviousWindow() = requestAdvance("prev", auto = false)
        override fun seekToPrevious() = requestAdvance("prev", auto = false)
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
            val playerCommands = MediaSession.ConnectionResult.DEFAULT_PLAYER_COMMANDS
                .buildUpon()
                .add(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
                .add(Player.COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
                .add(Player.COMMAND_SEEK_TO_NEXT)
                .add(Player.COMMAND_SEEK_TO_PREVIOUS)
                .build()
            return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
                .setAvailableSessionCommands(sessionCommands)
                .setAvailablePlayerCommands(playerCommands)
                .build()
        }

        override fun onCustomCommand(
            session: MediaSession,
            controller: MediaSession.ControllerInfo,
            customCommand: SessionCommand,
            args: Bundle
        ): ListenableFuture<SessionResult> {
            when (customCommand.customAction) {
                // 0.46 通知栏/锁屏切歌由 Service 自行执行，不依赖 Activity
                ACTION_PREV -> requestAdvance("prev", auto = false)
                ACTION_NEXT -> requestAdvance("next", auto = false)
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
        // 0.46 播放状态缓存（桥线程读队列状态时不直访 player）+ 完整性检查
        playerRef?.let { p ->
            cachedHasItem = p.mediaItemCount > 0
            cachedPlaying = p.isPlaying
            cachedMediaId = p.currentMediaItem?.mediaId ?: cachedMediaId
            cachedPositionMs = p.currentPosition
            if (p.duration > 0) cachedDurationMs = p.duration
            if (p.playbackState == Player.STATE_READY && p.duration > 0) {
                checkIntegrity(ended = false)
            }
        }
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
        // 0.48：睡眠停播全部入口（timer/ended/requestAdvance）统一在此 finalize
        finalizeCurrentEvent(StatsEndReason.SLEEP_STOP)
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
        synchronized(queueLock) { nativeQueue.setMode(repeat = repeat, shuffle = shuffle) }
        persistNativeQueue()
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
        synchronized(queueLock) {
            if (nativeQueue.repeat != repeat || nativeQueue.shuffle != shuffle) {
                nativeQueue.setMode(repeat = repeat, shuffle = shuffle)
            }
        }
    }

    /** 睡眠上下文（isLast/repeat/shuffle）以原生队列为准同步。 */
    private fun syncSleepContextFromQueue() {
        synchronized(queueLock) {
            ctxRepeat = nativeQueue.repeat
            ctxIsLast = nativeQueue.isLastInOrder()
            ctxShuffle = nativeQueue.shuffle
        }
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

    /* ---------------- 0.48 DNA 第 1 步：终止原因落盘 ---------------- */

    /**
     * finalize 当前事件：先 flush 收听段，再幂等写 end_reason/end_position_ms
     * （ENDED 用 duration，否则 cachedPositionMs）。已终止则不覆盖先行原因。
     */
    fun finalizeCurrentEvent(reason: String): Boolean {
        flushStatsSegment("finalize-$reason")
        val id = PlayStatsStore.currentEventId(this)
        val posMs = if (endedPositionMs > 0) endedPositionMs else cachedPositionMs
        endedPositionMs = 0L
        pendingEndReason = null
        if (id <= 0) return false
        return try {
            val store = statsStore ?: PlayStatsStore(this).also { statsStore = it }
            val r = store.finalize(id, reason, posMs) ?: return false
            Log.i(TAG, "stats finalize id=$id reason=$reason listenedMs=${r.listenedMs} " +
                "posMs=$posMs access=${r.access}")
            true
        } catch (e: Exception) {
            Log.w(TAG, "stats finalize failed: ${e.message}")
            false
        }
    }

    /**
     * 0.48：已终止事件同条目恢复出声补开新事件（见 StatsEndReason.
     * shouldResumeBegin）。延迟 800ms 给 JS statsBegin 先行（会话重置/
     * Activity 重建时 JS 会 begin），届时当前事件已是未终止新事件则跳过。
     */
    private fun scheduleResumeStatsBegin() {
        handler.postDelayed({
            if (!statsPlaying) return@postDelayed
            val info = currentEventInfo() ?: return@postDelayed
            if (!StatsEndReason.shouldResumeBegin(
                    info.endReason, info.entryId, cachedMediaId, pendingStatsEntry != null,
                )
            ) return@postDelayed
            val entry = synchronized(queueLock) { nativeQueue.current() }
                ?.takeIf { it.entryId == cachedMediaId } ?: return@postDelayed
            Log.i(TAG, "stats resume-begin after ${info.endReason} entry=${entry.entryId}")
            beginNativeStats(entry)
        }, 800L)
    }

    /** 先行原因登记（先到先得）：委托 JS 换源中的 error_skip，换源成功清除。 */
    fun notePendingEndReason(reason: String) {
        if (pendingEndReason == null) {
            pendingEndReason = reason
            Log.i(TAG, "stats pending endReason=$reason id=${PlayStatsStore.currentEventId(this)}")
        }
    }

    fun clearPendingEndReason() { pendingEndReason = null }

    private fun currentEventInfo(): PlayStatsStore.EventInfo? = try {
        (statsStore ?: PlayStatsStore(this).also { statsStore = it })
            .eventInfo(PlayStatsStore.currentEventId(this))
    } catch (e: Exception) { null }

    /**
     * JS statsBegin 前：旧事件与新曲不同身份且未终止 -> 按 manual_select/
     * interrupted（或先行 pending）finalize；同身份（Activity 重建对齐等）
     * 不 finalize，旧事件成孤儿由 afterStatsBegin 回填 unknown。
     */
    fun beforeStatsBegin(newEntryId: String, newTrackKey: String) {
        val info = currentEventInfo()
        if (info == null || info.endReason != null) {
            flushStatsSegment("begin"); pendingEndReason = null; return
        }
        if (StatsEndReason.sameIdentity(info.entryId, info.trackKey, newEntryId, newTrackKey)) {
            flushStatsSegment("begin"); pendingEndReason = null; return
        }
        finalizeCurrentEvent(
            StatsEndReason.forSelect(
                auto = false, isPlaying = statsPlaying,
                pauseStartedMonoMs = pauseStartedMonoMs,
                nowMonoMs = PlayStatsStore.monoNow(), pending = pendingEndReason,
            )
        )
    }

    /** 新事件 begin 后：孤儿回填 unknown + seek 累计清零 + 开新收听段。 */
    fun afterStatsBegin(newId: Long) {
        try {
            (statsStore ?: PlayStatsStore(this).also { statsStore = it })
                .backfillUnknown(newId)
        } catch (e: Exception) {
            Log.w(TAG, "stats backfill after begin failed: ${e.message}")
        }
        forwardSeekMs = 0L
        forwardSeekLogged = false
        onStatsEventBegan()
    }

    /* ---------------- 0.46 命令式队列协议 ---------------- */

    private fun delegateAvailable(): Boolean = commandListener != null

    private fun notifyJs(obj: JSONObject) {
        try { commandListener?.invoke(obj.toString()) } catch (e: Exception) {
            Log.w(TAG, "notifyJs failed: ${e.message}")
        }
    }

    private fun entryFromJson(obj: JSONObject): QueueEntry {
        val source = obj.optString("source")
        val sourceId = obj.optString("sourceId")
        return QueueEntry(
            entryId = obj.optString("entryId").ifBlank { obj.optString("queueEntryId") },
            trackId = obj.optString("trackId").ifBlank { obj.optString("id") }
                .ifBlank { "$source:$sourceId" },
            source = source,
            sourceId = sourceId,
            mediaMid = obj.optString("mediaMid").ifBlank { null },
            title = obj.optString("title"),
            artist = obj.optString("artist"),
            album = obj.optString("album"),
            artwork = obj.optString("artwork"),
            durationSec = obj.optDouble("duration", 0.0),
            access = obj.optString("access").ifBlank { null },
            // 只收本地稳定地址，http 临时播放地址不入原生队列
            audioUrl = obj.optString("audioUrl").takeIf {
                it.startsWith("content://") || it.startsWith("file://")
            },
        )
    }

    private fun entryToJson(e: QueueEntry): JSONObject = JSONObject()
        .put("entryId", e.entryId).put("trackId", e.trackId)
        .put("source", e.source).put("sourceId", e.sourceId)
        .put("mediaMid", e.mediaMid ?: JSONObject.NULL)
        .put("title", e.title).put("artist", e.artist).put("album", e.album)
        .put("artwork", e.artwork).put("duration", e.durationSec)
        .put("access", e.access ?: JSONObject.NULL)
        .put("audioUrl", e.directUrl ?: JSONObject.NULL)
        .put("supported", e.nativeSupported)

    /** 原生队列状态（位置权威）：JS 按此渲染/对齐，不反向整份提交。 */
    fun queueStateJson(includeEntries: Boolean = true): JSONObject {
        val out = JSONObject()
            .put("supported", true)
            .put("hasItem", cachedHasItem)
            .put("playing", cachedPlaying)
            .put("mediaId", cachedMediaId)
            .put("position", cachedPositionMs / 1000.0)
            .put("duration", cachedDurationMs / 1000.0)
            .put("lastError", lastQueueError)
            .put("lastDegradation", lastDegradation)
        synchronized(queueLock) {
            out.put("revision", nativeQueue.revision)
                .put("index", nativeQueue.currentIndex)
                .put("repeat", nativeQueue.repeat)
                .put("shuffle", nativeQueue.shuffle)
                .put("tier", nativeQueue.tier)
                .put("queueLength", nativeQueue.entries.size)
                .put("currentEntryId", nativeQueue.current()?.entryId ?: "")
            if (includeEntries) {
                val arr = JSONArray()
                nativeQueue.entries.forEach { arr.put(entryToJson(it)) }
                out.put("entries", arr)
            }
        }
        return out
    }

    private fun persistNativeQueue() {
        try {
            val json = synchronized(queueLock) {
                val arr = JSONArray()
                nativeQueue.entries.forEach { arr.put(entryToJson(it)) }
                JSONObject()
                    .put("entries", arr)
                    .put("index", nativeQueue.currentIndex)
                    .put("repeat", nativeQueue.repeat)
                    .put("shuffle", nativeQueue.shuffle)
                    .put("tier", nativeQueue.tier)
                    .toString()
            }
            getSharedPreferences("sonic_queue", MODE_PRIVATE)
                .edit().putString("queue", json).apply()
        } catch (e: Exception) {
            Log.w(TAG, "persistNativeQueue failed: ${e.message}")
        }
    }

    private fun restoreNativeQueue() {
        try {
            val text = getSharedPreferences("sonic_queue", MODE_PRIVATE)
                .getString("queue", null) ?: return
            val obj = JSONObject(text)
            val arr = obj.optJSONArray("entries") ?: return
            val entries = (0 until arr.length()).mapNotNull { i ->
                arr.optJSONObject(i)?.let { entryFromJson(it) }
            }
            synchronized(queueLock) {
                nativeQueue.replace(
                    entries, obj.optInt("index", 0),
                    obj.optString("repeat", "off"), obj.optBoolean("shuffle", false),
                    obj.optString("tier", "lossless"),
                )
            }
            syncSleepContextFromQueue()
            Log.i(TAG, "native queue restored size=${entries.size} index=${obj.optInt("index", 0)}")
        } catch (e: Exception) {
            Log.w(TAG, "restoreNativeQueue failed: ${e.message}")
        }
    }

    /**
     * JS 命令入口（桥线程调用，队列操作加锁、播放操作切主线程）。
     * replace 只用于用户点播新列表（force）与启动无播放时恢复（非 force）；
     * 非 force 且原生正在播且条目表不同 -> 拒绝并回 adopted 状态，
     * JS 按原生位置对齐，启动冲突不分叉。
     */
    fun applyQueueCommand(jsonText: String): JSONObject {
        val obj = try { JSONObject(jsonText) } catch (e: Exception) {
            return JSONObject().put("supported", true).put("accepted", false)
                .put("reason", "bad-json")
        }
        val type = obj.optString("type")
        var accepted = false
        var adopted = false
        var wasCurrent = false
        var reason = ""
        when (type) {
            "replace" -> {
                val arr = obj.optJSONArray("entries") ?: JSONArray()
                var entries = (0 until arr.length()).mapNotNull { i ->
                    arr.optJSONObject(i)?.let { entryFromJson(it) }
                }
                var index = obj.optInt("index", 0)
                if (entries.size > MAX_NATIVE_QUEUE) {
                    val start = maxOf(0, minOf(index - 500, entries.size - MAX_NATIVE_QUEUE))
                    entries = entries.subList(start, start + MAX_NATIVE_QUEUE)
                    index -= start
                }
                val force = obj.optBoolean("force", false)
                synchronized(queueLock) {
                    val incomingIds = entries.map { it.entryId }
                    val existingIds = nativeQueue.entries.map { it.entryId }
                    if (!force && cachedHasItem && nativeQueue.current() != null &&
                        incomingIds != existingIds
                    ) {
                        adopted = true
                        reason = "native-playing"
                    } else {
                        nativeQueue.replace(
                            entries, index,
                            obj.optString("repeat", nativeQueue.repeat),
                            if (obj.has("shuffle")) obj.optBoolean("shuffle") else nativeQueue.shuffle,
                            obj.optString("tier", nativeQueue.tier),
                        )
                        accepted = true
                    }
                }
                if (accepted) {
                    if (force) { advanceToken++; activeChain = null }
                    persistNativeQueue(); syncSleepContextFromQueue()
                }
            }
            "enqueue" -> {
                val entry = obj.optJSONObject("entry")?.let { entryFromJson(it) }
                if (entry != null) {
                    synchronized(queueLock) {
                        accepted = nativeQueue.enqueue(entry, obj.optBoolean("next", false))
                    }
                }
                if (accepted) { persistNativeQueue(); syncSleepContextFromQueue() }
            }
            "remove" -> {
                val result = synchronized(queueLock) { nativeQueue.remove(obj.optString("entryId")) }
                accepted = result != null
                wasCurrent = result?.wasCurrent == true
                if (accepted) {
                    persistNativeQueue(); syncSleepContextFromQueue()
                    if (synchronized(queueLock) { nativeQueue.entries.isEmpty() }) {
                        handler.post {
                            advanceToken++; activeChain = null
                            playerRef?.stop(); playerRef?.clearMediaItems()
                            cachedHasItem = false; cachedMediaId = ""
                        }
                    }
                }
            }
            "move" -> {
                synchronized(queueLock) {
                    accepted = nativeQueue.move(obj.optString("entryId"), obj.optInt("toIndex", 0))
                }
                if (accepted) { persistNativeQueue(); syncSleepContextFromQueue() }
            }
            "setCurrent" -> {
                synchronized(queueLock) { accepted = nativeQueue.setCurrent(obj.optString("entryId")) }
                if (accepted) { persistNativeQueue(); syncSleepContextFromQueue() }
            }
            "replaceEntry" -> {
                val entry = obj.optJSONObject("entry")?.let { entryFromJson(it) }
                if (entry != null) {
                    synchronized(queueLock) {
                        accepted = nativeQueue.replaceEntry(obj.optString("entryId"), entry)
                    }
                }
                if (accepted) { persistNativeQueue(); syncSleepContextFromQueue() }
            }
            "setMode" -> {
                synchronized(queueLock) {
                    nativeQueue.setMode(
                        repeat = obj.optString("repeat", nativeQueue.repeat),
                        shuffle = if (obj.has("shuffle")) obj.optBoolean("shuffle") else nativeQueue.shuffle,
                        tier = obj.optString("tier", nativeQueue.tier),
                    )
                }
                accepted = true
                persistNativeQueue(); syncSleepContextFromQueue()
            }
            "clear" -> {
                synchronized(queueLock) { nativeQueue.clear() }
                accepted = true
                persistNativeQueue(); syncSleepContextFromQueue()
                handler.post {
                    advanceToken++; activeChain = null
                    playerRef?.stop(); playerRef?.clearMediaItems()
                    cachedHasItem = false; cachedMediaId = ""
                }
            }
            "next", "prev" -> {
                accepted = synchronized(queueLock) { nativeQueue.entries.isNotEmpty() }
                if (accepted) {
                    val auto = obj.optBoolean("auto", false)
                    handler.post { requestAdvance(type, auto) }
                } else {
                    reason = "empty-queue"
                }
            }
            "state" -> accepted = true
            else -> reason = "unknown-command"
        }
        val includeEntries = type == "replace" || type == "state"
        return JSONObject()
            .put("supported", true)
            .put("accepted", accepted)
            .put("adopted", adopted)
            .put("wasCurrent", wasCurrent)
            .put("reason", reason)
            .put("state", queueStateJson(includeEntries))
    }

    /**
     * JS load 已载入当前曲（MainActivity 主线程调用）：原生位置对齐到该
     * 条目，记录 altUrls/降档计数供原生错误重试；commitEntry 时同步条目
     * 内容（换源成功），fallback 试载不提交、失败不污染队列条目。
     */
    fun noteExternalLoad(obj: JSONObject) {
        val entryId = obj.optString("id")
        val source = obj.optString("source")
        val sourceId = obj.optString("sourceId")
        // 0.48：JS 载入不同条目 = 旧事件在此结束（位置还是旧曲的 cachedPositionMs）。
        // 主动点播 manual_select、暂停>10s interrupted、auto 载入 completed；
        // 原生切歌/委托路径已先 finalize 的幂等不覆盖。同条目载入（alt/降档/
        // 换源试载/重试）沿用同事件，清先行 pending（如委托换源中的 error_skip）。
        val info = currentEventInfo()
        if (info != null && info.endReason == null) {
            if (StatsEndReason.sameIdentity(info.entryId, info.trackKey, entryId, "$source:$sourceId")) {
                pendingEndReason = null
            } else {
                finalizeCurrentEvent(
                    StatsEndReason.forSelect(
                        auto = obj.optBoolean("auto", false), isPlaying = statsPlaying,
                        pauseStartedMonoMs = pauseStartedMonoMs,
                        nowMonoMs = PlayStatsStore.monoNow(), pending = pendingEndReason,
                    )
                )
                forwardSeekMs = 0L; forwardSeekLogged = false
            }
        }
        advanceToken++
        activeChain = null
        synchronized(queueLock) {
            if (nativeQueue.indexOf(entryId) >= 0) {
                nativeQueue.setCurrent(entryId)
                if (obj.optBoolean("commitEntry", true)) {
                    nativeQueue.replaceEntry(entryId, QueueEntry(
                        entryId = entryId,
                        trackId = obj.optString("trackId").ifBlank { "$source:$sourceId" },
                        source = source, sourceId = sourceId,
                        mediaMid = obj.optString("mediaMid").ifBlank { null },
                        title = obj.optString("title"), artist = obj.optString("artist"),
                        album = obj.optString("album"), artwork = obj.optString("artwork"),
                        durationSec = obj.optLong("durationMs", 0L) / 1000.0,
                        access = obj.optString("access").ifBlank { null },
                        audioUrl = obj.optString("url").takeIf {
                            it.startsWith("content://") || it.startsWith("file://")
                        },
                    ))
                }
            }
            val tier = obj.optString("tier", "")
            if (tier.isNotEmpty() && tier != nativeQueue.tier) {
                nativeQueue.setMode(tier = tier)
            }
        }
        persistNativeQueue(); syncSleepContextFromQueue()
        val altArr = obj.optJSONArray("altUrls")
        val altUrls = if (altArr == null) emptyList() else
            (0 until altArr.length()).mapNotNull { altArr.optString(it).ifBlank { null } }
        val headersObj = obj.optJSONObject("headers")
        val headers = mutableMapOf<String, String>()
        if (headersObj != null) for (k in headersObj.keys()) headers[k] = headersObj.optString(k)
        currentLoad = CurrentLoad(
            entryId = entryId, source = source, sourceId = sourceId,
            altUrls = altUrls, altIndex = obj.optInt("altIndex", 0),
            retryCap = obj.optInt("qualityCap", 0),
            qualityLabel = obj.optString("quality"), headers = headers,
            expectedDurationSec = obj.optLong("durationMs", 0L) / 1000.0,
            access = obj.optString("access").ifBlank { null },
            loadId = ++loadCounter,
        )
        pendingStatsEntry = null // JS 载入由 JS 记历史/统计
        endedPositionMs = 0L
        cachedHasItem = true
        cachedMediaId = entryId
        cachedPositionMs = obj.optLong("startPositionMs", 0L)
        cachedDurationMs = 0L
    }

    /* ---------------- 0.46 Service 自动切歌 ---------------- */

    fun requestAdvance(direction: String, auto: Boolean, forError: Boolean = false) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            handler.post { requestAdvance(direction, auto, forError) }
            return
        }
        val delegate = delegateAvailable()
        val plan: AdvancePlan
        synchronized(queueLock) {
            if (nativeQueue.entries.isEmpty()) {
                // 队列未同步（旧状态）：有 JS 委托旧逻辑，无 JS 无操作不崩
                if (delegate) commandListener?.invoke(direction)
                return
            }
            if (auto && !forError && (stopsAtTrackEnd() ||
                    (sleepMode == "timer" && sleepDeadlineMs in 1..System.currentTimeMillis()))
            ) {
                triggerSleepStop("ended")
                return
            }
            plan = if (direction == "prev") {
                nativeQueue.planPrev(cachedPositionMs / 1000.0, delegate)
            } else {
                nativeQueue.planNext(auto, delegate, forError = forError)
            }
        }
        if (!auto) clearStopLatch()
        // 0.48：切歌判定挂此处——completed/manual_next/manual_prev/interrupted/
        // error_skip/queue_end；RESTART 不结束事件只重置位置跟踪（见分支）。
        val endReason = StatsEndReason.forAdvance(
            direction, auto, forError, plan.kind, statsPlaying,
            pauseStartedMonoMs, PlayStatsStore.monoNow(), pendingEndReason,
        )
        Log.i(TAG, "advance dir=$direction auto=$auto forError=$forError kind=${plan.kind} " +
            "candidates=${plan.candidateIndices} skipped=${plan.skippedUnsupported.size} " +
            "delegate=$delegate endReason=$endReason")
        if (endReason != null) finalizeCurrentEvent(endReason)
        else if (plan.kind == AdvanceKind.RESTART) {
            endedPositionMs = 0L; pendingEndReason = null
        }
        when (plan.kind) {
            AdvanceKind.EMPTY -> if (delegate) commandListener?.invoke(direction)
            AdvanceKind.REPLAY -> {
                advanceToken++; activeChain = null
                val entry = synchronized(queueLock) { nativeQueue.current() }
                playerRef?.seekTo(0); playerRef?.play()
                cachedPositionMs = 0L
                pendingStatsEntry = entry
                if (entry != null) notifyJs(JSONObject()
                    .put("type", "nativeReplay").put("entryId", entry.entryId)
                    .put("index", synchronized(queueLock) { nativeQueue.currentIndex })
                            .put("queueRev", synchronized(queueLock) { nativeQueue.revision }))
            }
            AdvanceKind.RESTART -> {
                advanceToken++; activeChain = null
                playerRef?.seekTo(0)
                cachedPositionMs = 0L
                val entry = synchronized(queueLock) { nativeQueue.current() }
                if (entry != null) notifyJs(JSONObject()
                    .put("type", "nativeRestart").put("entryId", entry.entryId)
                    .put("index", synchronized(queueLock) { nativeQueue.currentIndex })
                            .put("queueRev", synchronized(queueLock) { nativeQueue.revision }))
            }
            AdvanceKind.STOP -> {
                advanceToken++; activeChain = null
                playerRef?.pause()
                if (direction == "next") { playerRef?.seekTo(0); cachedPositionMs = 0L }
                if (plan.skippedUnsupported.isNotEmpty()) {
                    lastDegradation = "原生切歌跳过不支持的 ${plan.skippedUnsupported.size} 首" +
                        "（插件/LX/本地等）后停止：无可原生取链的下一首"
                }
                val entry = synchronized(queueLock) { nativeQueue.current() }
                notifyJs(JSONObject()
                    .put("type", "nativeStopped").put("reason", plan.reason)
                    .put("entryId", entry?.entryId ?: "")
                    .put("index", synchronized(queueLock) { nativeQueue.currentIndex })
                    .put("skippedUnsupported", JSONArray(plan.skippedUnsupported)))
            }
            AdvanceKind.CANDIDATES -> {
                if (plan.skippedUnsupported.isNotEmpty()) {
                    lastDegradation = "原生切歌已跳过不支持的 ${plan.skippedUnsupported.size} 首" +
                        "（插件/LX/本地等，Activity 不存在时无法取链）"
                }
                val chain = AdvanceChain(plan, 0, auto, direction, ++advanceToken)
                activeChain = chain
                tryCandidate(chain)
            }
        }
    }

    private fun tryCandidate(chain: AdvanceChain) {
        val entry: QueueEntry
        val index: Int
        synchronized(queueLock) {
            index = chain.plan.candidateIndices.getOrNull(chain.pos) ?: -1
            val e = nativeQueue.entries.getOrNull(index)
            if (e == null) {
                handler.post { advanceFailure(chain, null, "QUEUE_CHANGED", "队列已变化") }
                return
            }
            entry = e
            nativeQueue.setCurrent(entry.entryId) // 位置权威先移动，JS 按事件对齐
        }
        persistNativeQueue(); syncSleepContextFromQueue()
        notifyJs(JSONObject()
            .put("type", "nativeTransition").put("phase", "loading")
            .put("entryId", entry.entryId).put("index", index)
            .put("auto", chain.auto).put("direction", chain.direction)
            .put("source", entry.source).put("title", entry.title))
        entry.directUrl?.let { direct ->
            // 本地 content/file 直接 load（双通道之一），不取链不改 entryId
            loadUrl(entry, direct, emptyList(), altIndex = 0, retryCap = 0,
                qualityLabel = "", headers = emptyMap(), auto = chain.auto)
            activeChain = null
            return
        }
        if (!entry.nativeSupported) {
            if (delegateAvailable()) {
                activeChain = null
                notifyJs(JSONObject()
                    .put("type", "delegateUnsupported")
                    .put("entryId", entry.entryId).put("index", index)
                    .put("auto", chain.auto).put("direction", chain.direction)
                    .put("source", entry.source))
            } else {
                advanceFailure(chain, entry, "NATIVE_UNSUPPORTED",
                    "${entry.source} 不支持原生切歌取链")
            }
            return
        }
        resolveAndLoad(entry, retryCap = 0, auto = chain.auto, token = chain.token,
            chain = chain) { code, msg ->
            advanceFailure(chain, entry, code, msg)
        }
    }

    /**
     * in-flight 自动/手动切歌有效性：候选仍为当前条目 -> 有效（结构变更
     * 不打断，下一决策读最新队列）；候选已被删除 -> 失效，auto 链按删除
     * 后当前 index 重决策（播删除语义选定的条目），手动链交 JS remove
     * 流程载入不重入；候选仍在队但位置被手动命令移走 -> 放弃不重入。
     */
    private fun chainStillValid(chain: AdvanceChain, entry: QueueEntry): Boolean {
        val (exists, isCurrent, currentIdx) = synchronized(queueLock) {
            Triple(
                nativeQueue.indexOf(entry.entryId) >= 0,
                nativeQueue.current()?.entryId == entry.entryId,
                nativeQueue.currentIndex,
            )
        }
        if (isCurrent) return true
        activeChain = null
        if (!exists && chain.auto && currentIdx >= 0) {
            Log.i(TAG, "advance invalidated by removal entry=${entry.entryId}, " +
                "re-decide at index=$currentIdx")
            val plan = AdvancePlan(AdvanceKind.CANDIDATES, candidateIndices = listOf(currentIdx))
            val next = AdvanceChain(plan, 0, auto = true, chain.direction, ++advanceToken)
            activeChain = next
            tryCandidate(next)
        } else {
            Log.i(TAG, "advance abandoned entry=${entry.entryId} exists=$exists auto=${chain.auto}")
        }
        return false
    }

    private fun advanceFailure(chain: AdvanceChain, entry: QueueEntry?, code: String, message: String) {
        if (Looper.myLooper() != Looper.getMainLooper()) {
            handler.post { advanceFailure(chain, entry, code, message) }
            return
        }
        if (chain.token != advanceToken) return
        lastQueueError = "$code $message"
        Log.w(TAG, "advance failure entry=${entry?.entryId} source=${entry?.source} code=$code")
        if (delegateAvailable() && entry != null) {
            // JS 存活：跨源 fallback 只在 JS（原生无跨源 fallback，如实降级）
            activeChain = null
            notifyJs(JSONObject()
                .put("type", "delegateFailure")
                .put("entryId", entry.entryId)
                .put("index", synchronized(queueLock) { nativeQueue.currentIndex })
                .put("code", code).put("message", message)
                .put("auto", chain.auto).put("exhaustedAltDowngrade", true))
            return
        }
        if (chain.pos + 1 < chain.plan.candidateIndices.size) {
            lastDegradation = "原生切歌无跨源 fallback：${entry?.source ?: ""} 取链失败" +
                "（$code）后跳过该条目继续下一首"
            val next = chain.copy(pos = chain.pos + 1)
            activeChain = next
            tryCandidate(next)
            return
        }
        activeChain = null
        lastDegradation = "原生切歌无跨源 fallback：${entry?.source ?: ""} 取链失败" +
            "（$code）且无更多可播候选，已停止"
        playerRef?.pause()
        notifyJs(JSONObject()
            .put("type", "nativeStopped").put("reason", "resolve-failed")
            .put("code", code).put("message", message)
            .put("entryId", entry?.entryId ?: "")
            .put("index", synchronized(queueLock) { nativeQueue.currentIndex })
                            .put("queueRev", synchronized(queueLock) { nativeQueue.revision }))
    }

    /** 后台取链（NativeResolver）后主线程载入；token 过期丢弃。 */
    private fun resolveAndLoad(
        entry: QueueEntry, retryCap: Int, auto: Boolean, token: Long,
        chain: AdvanceChain? = null,
        onFailure: (String, String) -> Unit,
    ) {
        val tier = synchronized(queueLock) { nativeQueue.tier }
        resolveExecutor.execute {
            try {
                val result = NativeResolver.resolve(this, NativeResolver.Request(
                    source = entry.source, sourceId = entry.sourceId,
                    mediaMid = entry.mediaMid, tier = tier, retryCap = retryCap,
                    expectedDurationSec = entry.durationSec, access = entry.access,
                ))
                handler.post {
                    if (token != advanceToken) return@post
                    // 双写竞态：in-flight 期间队列结构变更（queueRev 变化）时，
                    // 候选仍在队且仍是当前条目才载入（move/enqueue/删他条
                    // 原子生效、下一决策读最新队列）；候选被删则失效并按
                    // 删除后 index 重决策；位置被手动命令移走则放弃（手动优先）。
                    if (chain != null && !chainStillValid(chain, entry)) return@post
                    loadResolved(entry, result, retryCap, auto)
                }
            } catch (e: NativeResolver.ResolveException) {
                handler.post {
                    if (token == advanceToken &&
                        (chain == null || chainStillValid(chain, entry))
                    ) onFailure(e.code, e.message ?: e.code)
                }
            } catch (e: Exception) {
                handler.post {
                    if (token == advanceToken &&
                        (chain == null || chainStillValid(chain, entry))
                    ) {
                        onFailure("NATIVE_RESOLVE_FAILED", e.message ?: "原生取链失败")
                    }
                }
            }
        }
    }

    private fun loadResolved(
        entry: QueueEntry, result: NativeResolver.Result, retryCap: Int, auto: Boolean,
    ) {
        loadUrl(
            entry, result.url, result.altUrls, altIndex = 0, retryCap = retryCap,
            qualityLabel = result.qualityLabel ?: "", headers = result.headers, auto = auto,
        )
    }

    private fun loadUrl(
        entry: QueueEntry, url: String, altUrls: List<String>, altIndex: Int,
        retryCap: Int, qualityLabel: String, headers: Map<String, String>, auto: Boolean,
    ) {
        val player = playerRef ?: return
        currentAllowPrivate = false // 四内置源均为公网
        // headers：当前 url + altUrls（下一候选）保留，防驱逐后备选 host 403
        if (headers.isNotEmpty()) {
            putStreamHeaders(url, headers, altUrls.toSet())
        } else {
            retainStreamHeaders(setOf(url) + altUrls.toSet())
        }
        // 响度 onTrack 同步（换源键不同不复用增益）
        loudnessProcessor?.onTrack(
            "${entry.source}:${entry.sourceId}",
            (entry.durationSec * 1000).toLong(), 0L,
        )
        val metadata = MediaMetadata.Builder()
            .setTitle(entry.title.ifBlank { "未知曲目" })
            .setArtist(entry.artist.ifBlank { "未知艺人" })
            .setAlbumTitle(entry.album)
            .apply {
                if (entry.artwork.startsWith("https://")) {
                    setArtworkUri(android.net.Uri.parse(entry.artwork))
                }
            }
            .build()
        val item = MediaItem.Builder()
            .setUri(url).setMediaId(entry.entryId).setMediaMetadata(metadata).build()
        currentLoad = CurrentLoad(
            entryId = entry.entryId, source = entry.source, sourceId = entry.sourceId,
            altUrls = altUrls, altIndex = altIndex, retryCap = retryCap,
            qualityLabel = qualityLabel, headers = headers,
            expectedDurationSec = entry.durationSec, access = entry.access,
            loadId = ++loadCounter,
        )
        cachedHasItem = true
        cachedMediaId = entry.entryId
        cachedPositionMs = 0L
        cachedDurationMs = 0L
        pendingStatsEntry = entry
        syncSleepContextFromQueue()
        val uri = android.net.Uri.parse(url)
        Log.i(TAG, "native load source=${entry.source} quality=$qualityLabel " +
            "host=${uri.host ?: uri.scheme} altIndex=$altIndex retryCap=$retryCap")
        player.setMediaItem(item)
        player.prepare()
        val blocked = consumeAutoplayBlocked(auto)
        player.playWhenReady = !blocked
        notifyJs(JSONObject()
            .put("type", "nativeTransition").put("phase", "loaded")
            .put("entryId", entry.entryId)
            .put("index", synchronized(queueLock) { nativeQueue.currentIndex })
            .put("quality", qualityLabel).put("source", entry.source))
    }

    /** 当前曲失败（播放错误/完整性）：JS 存活委托跨源 fallback，否则原生跳过。 */
    private fun failurePath(code: String, message: String, exhaustedAltDowngrade: Boolean) {
        lastQueueError = "$code $message"
        val entry = synchronized(queueLock) { nativeQueue.current() }
        if (delegateAvailable()) {
            // 0.48：委托 JS 跨源 fallback，换源成功沿用同事件不算 error_skip；
            // 先登记 pending，失败后切走/选歌时以 error_skip finalize。
            notePendingEndReason(StatsEndReason.ERROR_SKIP)
            notifyJs(JSONObject()
                .put("type", "delegateFailure")
                .put("entryId", entry?.entryId ?: cachedMediaId)
                .put("index", synchronized(queueLock) { nativeQueue.currentIndex })
                .put("code", code).put("message", message)
                .put("auto", true).put("exhaustedAltDowngrade", exhaustedAltDowngrade))
            return
        }
        // 连续不可播上限：最多跳过队列长度首，超限停 error 不无限循环
        consecutiveNativeFailures++
        val queueSize = synchronized(queueLock) { nativeQueue.entries.size }
        if (consecutiveNativeFailures > maxOf(1, queueSize)) {
            lastDegradation = "连续 $consecutiveNativeFailures 首不可播（$code），已达上限停止"
            finalizeCurrentEvent(StatsEndReason.ERROR_SKIP)
            playerRef?.pause()
            notifyJs(JSONObject()
                .put("type", "nativeStopped").put("reason", "resolve-failed")
                .put("code", code).put("message", message)
                .put("entryId", entry?.entryId ?: "")
                .put("index", synchronized(queueLock) { nativeQueue.currentIndex }))
            return
        }
        lastDegradation = "原生播放失败无跨源 fallback（$code），跳过当前条目" +
            "（连续失败 $consecutiveNativeFailures/$queueSize）"
        requestAdvance("next", auto = true, forError = true)
    }

    private fun handleNativePlayerError(error: PlaybackException) {
        val load = currentLoad ?: return
        if (errorHandledLoadId == load.loadId) return
        errorHandledLoadId = load.loadId
        Log.e(TAG, "native player error code=${error.errorCodeName} entry=${load.entryId} " +
            "source=${load.source} altIndex=${load.altIndex} retryCap=${load.retryCap}")
        val entry = synchronized(queueLock) {
            nativeQueue.entries.firstOrNull { it.entryId == load.entryId }
        }
        val jsCode = when {
            error.errorCodeName.contains("NETWORK") || error.errorCodeName.contains("IO_") -> "MEDIA_NETWORK"
            error.errorCodeName.contains("DECOD") || error.errorCodeName.contains("PARSING") -> "MEDIA_DECODE"
            error.errorCodeName.contains("UNSUPPORTED") || error.errorCodeName.contains("FORMAT") -> "MEDIA_UNSUPPORTED"
            else -> "MEDIA_ERROR"
        }
        if (entry == null || !entry.nativeSupported) {
            // 插件/LX/本地等 JS 载入曲目：alt/降档/换源都在 JS，委托处理
            failurePath(jsCode, "播放失败（${error.errorCodeName}）", exhaustedAltDowngrade = false)
            return
        }
        // 同档 altUrls 备选 host 先行（与 JS 顺序一致）
        if (load.altIndex < load.altUrls.size) {
            val nextAlt = load.altIndex + 1
            loadUrl(entry, load.altUrls[load.altIndex], load.altUrls, nextAlt,
                load.retryCap, load.qualityLabel, load.headers, auto = true)
            return
        }
        // 再降档取链
        val tier = synchronized(queueLock) { nativeQueue.tier }
        if (load.retryCap < NativeResolver.maxDowngradeRetries(entry.source, tier)) {
            val token = ++advanceToken
            resolveAndLoad(entry, load.retryCap + 1, auto = true, token = token) { code, msg ->
                failurePath(code, msg, exhaustedAltDowngrade = true)
            }
            return
        }
        failurePath(jsCode, "播放失败（${error.errorCodeName}）", exhaustedAltDowngrade = true)
    }

    /**
     * 完整性校验原生路径（与 JS audio-validation 同口径）：确认试听/截断
     * 才走失败路径；可疑/码率不一致只记日志（JS 存活时其侧记健康/诊断）。
     * 返回 true 表示已接管（调用方不要再按正常播完切歌）。
     */
    private fun checkIntegrity(ended: Boolean): Boolean {
        val load = currentLoad ?: return false
        val player = playerRef ?: return false
        if (player.duration <= 0) return false
        if (ended) {
            if (integrityEndedCheckedLoadId == load.loadId) return false
            integrityEndedCheckedLoadId = load.loadId
        } else {
            if (integrityPlayCheckedLoadId == load.loadId) return false
            integrityPlayCheckedLoadId = load.loadId
        }
        var bitrateKbps = 0
        try {
            for (group in player.currentTracks.groups) {
                if (group.type != C.TRACK_TYPE_AUDIO) continue
                for (i in 0 until group.length) {
                    if (!group.isTrackSelected(i)) continue
                    val br = group.getTrackFormat(i).bitrate
                    if (br > 0) bitrateKbps = br / 1000
                }
            }
        } catch (e: Exception) { /* 读不到码率按未知 */ }
        val r = NativeResolver.validateIntegrity(
            expectedDuration = load.expectedDurationSec,
            actualDuration = player.duration / 1000.0,
            access = load.access, source = load.source,
            qualityLabel = load.qualityLabel, bitrateKbps = bitrateKbps, ended = ended,
        )
        if (r.status == "VALID" || r.status == "UNKNOWN" || r.status == "EXEMPT") return false
        Log.w(TAG, "integrity ${r.status} code=${r.code} source=${load.source} " +
            "expected=${r.expectedDuration} actual=${r.actualDuration} ended=$ended")
        if (!r.shouldFallback) return false
        failurePath(
            r.code,
            if (r.status == "TRUNCATED") "音频内容提前截断" else "检测到试听片段",
            exhaustedAltDowngrade = true,
        )
        return true
    }

    private fun beginNativeStats(entry: QueueEntry) {
        try {
            // 0.48：旧事件正常已在 requestAdvance finalize；漏网的不同条目
            // 按先行 pending/completed 收尾，同条目（REPLAY）旧事件已 completed。
            val info = currentEventInfo()
            if (info != null && info.endReason == null &&
                !StatsEndReason.sameIdentity(
                    info.entryId, info.trackKey, entry.entryId, "${entry.source}:${entry.sourceId}"
                )
            ) {
                finalizeCurrentEvent(
                    StatsEndReason.forSelect(
                        auto = true, isPlaying = statsPlaying,
                        pauseStartedMonoMs = pauseStartedMonoMs,
                        nowMonoMs = PlayStatsStore.monoNow(), pending = pendingEndReason,
                    )
                )
            } else {
                flushStatsSegment("native-begin")
            }
            val store = statsStore ?: PlayStatsStore(this).also { statsStore = it }
            val id = store.begin(JSONObject()
                .put("trackKey", "${entry.source}:${entry.sourceId}")
                .put("source", entry.source).put("sourceId", entry.sourceId)
                .put("title", entry.title).put("artist", entry.artist)
                .put("album", entry.album).put("artwork", entry.artwork)
                .put("duration", entry.durationSec.toInt())
                .put("entryId", entry.entryId)
                .put("access", entry.access ?: JSONObject.NULL))
            PlayStatsStore.setCurrentEventId(this, id)
            afterStatsBegin(id)
        } catch (e: Exception) {
            Log.w(TAG, "beginNativeStats failed: ${e.message}")
        }
    }

    companion object {
        private const val TAG = "Sonic"
        const val ACTION_PREV = "com.ning.sonic.PREV"
        const val ACTION_NEXT = "com.ning.sonic.NEXT"
        const val ACTION_SLEEP_CANCEL = "com.ning.sonic.SLEEP_CANCEL"
        private const val SLEEP_FADE_SECS = 12.0
        private const val MAX_NATIVE_QUEUE = 2000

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
         * JS 委托/事件通道。Activity 存活时注册：原生切歌事件与
         * delegateUnsupported/delegateFailure（JSON 字符串）经此回 JS；
         * Activity 不存在时为 null，Service 自行切歌/跳过降级。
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

        /**
         * 写入当前曲请求头；keepUrls（altUrls 下一候选）同 headers 一并保留，
         * 防驱逐后备选 host 无 Referer 403。旧曲条目清掉，上限/TTL 不变，
         * 驱逐时不淘汰当前与 keepUrls。
         */
        fun putStreamHeaders(
            url: String, headers: Map<String, String>, keepUrls: Set<String> = emptySet(),
        ) {
            val now = System.currentTimeMillis()
            val keep = keepUrls + url
            streamHeaderTimes.entries.removeIf {
                now - it.value > STREAM_HEADERS_TTL_MS && it.key !in keep
            }
            streamHeaders.keys.retainAll(streamHeaderTimes.keys + keep)
            streamHeaders.keys.removeIf { it !in keep }
            streamHeaderTimes.keys.removeIf { it !in keep }
            for (u in keep) {
                streamHeaders[u] = headers
                streamHeaderTimes[u] = now
            }
            while (streamHeaders.size > STREAM_HEADERS_MAX) {
                val oldest = streamHeaderTimes.entries
                    .filter { it.key !in keep }.minByOrNull { it.value } ?: break
                streamHeaders.remove(oldest.key)
                streamHeaderTimes.remove(oldest.key)
            }
        }

        /** 无请求头时只保留当前+候选 url 的既有条目，清旧曲。 */
        fun retainStreamHeaders(keepUrls: Set<String>) {
            streamHeaders.keys.removeIf { it !in keepUrls }
            streamHeaderTimes.keys.removeIf { it !in keepUrls }
        }

        fun clearStreamHeaders() {
            streamHeaders.clear()
            streamHeaderTimes.clear()
        }
    }
}
