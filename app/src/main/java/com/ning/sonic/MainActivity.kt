@file:OptIn(androidx.media3.common.util.UnstableApi::class)

package com.ning.sonic

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ComponentName
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.webkit.ConsoleMessage
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.session.MediaController
import androidx.media3.session.SessionToken
import androidx.media3.common.util.UnstableApi
import androidx.webkit.WebViewAssetLoader
import com.google.common.util.concurrent.MoreExecutors
import org.json.JSONObject

/**
 * Sonic 安卓混合壳（路线 A）：单 Activity + WebView 复用现有 Web UI，
 * 播放走 PlaybackService 的原生 Media3/ExoPlayer。
 *
 * JS 桥接（window.SonicNative，见 assets/www/src/core/player.js 的适配）：
 *   isNative() / platform() / load(json) / play() / pause() / seekTo(ms)
 *   setVolume(0..1) / stop() / getState()
 * 原生 -> JS 事件：window.__sonicNativeEvent(json)
 *   {type: playing|paused|buffering|ended|error|time, position, duration, message}
 * 通知栏切歌命令：window.__sonicNativeCommand('prev'|'next')
 */
class MainActivity : Activity() {

    private lateinit var webView: WebView
    private var rootLayout: android.widget.FrameLayout? = null
    private var controller: MediaController? = null
    // 0.17.1：MediaController 连接 Future 成员化，销毁时取消/释放防竞态
    private var controllerFuture: com.google.common.util.concurrent.ListenableFuture<MediaController>? = null
    @Volatile private var activityDestroyed = false
    // 0.17.1：插件链接导入有界池（2 并发/队列 4）+ 同 URL 去重 + 销毁取消
    private val importPool = java.util.concurrent.ThreadPoolExecutor(
        2, 2, 30L, java.util.concurrent.TimeUnit.SECONDS,
        java.util.concurrent.ArrayBlockingQueue(4),
        { r -> Thread(r, "sonic-plugin-import").apply { isDaemon = true } },
        java.util.concurrent.ThreadPoolExecutor.AbortPolicy()
    )
    private val importFutures =
        java.util.concurrent.ConcurrentHashMap<String, java.util.concurrent.Future<*>>()
    private var fileChooserCallback: ValueCallback<Array<Uri>>? = null
    // 0.22 备份导出：待写内容（CREATE_DOCUMENT 返回后写入）
    @Volatile private var pendingBackupExport: String? = null
    private val handler = Handler(Looper.getMainLooper())

    // 供 JS 桥线程同步查询的状态缓存（controller 只能在主线程访问）
    @Volatile private var cachedReady = false
    @Volatile private var cachedHasItem = false
    @Volatile private var cachedPlaying = false
    // 0.15：load 序号 + 当前曲目/进度缓存，供过期 load 丢弃与 JS 恢复对齐
    @Volatile private var currentLoadSeq = 0L
    @Volatile private var cachedMediaId = ""
    @Volatile private var cachedPositionMs = 0L
    @Volatile private var cachedDurationMs = 0L
    // 0.16 音频诊断：当前音频轨格式缓存（controller 只能主线程访问，桥线程读缓存）
    @Volatile private var cachedFormatJson: String = ""
    // 0.20 倍速：探测结果与实际速度缓存（桥线程读，controller 主线程写）
    @Volatile private var cachedSpeed = 1f
    @Volatile private var cachedSpeedSupported: Boolean? = null
    private var audioDeviceCallback: AudioDeviceCallback? = null
    // 0.31 启动体验：原生 overlay + 首屏就绪信号
    private var splashOverlay: android.view.View? = null
    private var splashShownAtMs = 0L
    @Volatile private var firstContentReady = false
    private var splashDismissed = false
    private var notificationPermissionRequested = false

    private val timeTicker = object : Runnable {
        override fun run() {
            val c = controller
            if (c != null && c.mediaItemCount > 0 &&
                (c.isPlaying || c.playbackState == Player.STATE_BUFFERING)
            ) {
                cachedPositionMs = c.currentPosition
                if (c.duration > 0) cachedDurationMs = c.duration
                sendEvent("time", c.currentPosition, c.duration)
            }
            handler.postDelayed(this, 500)
        }
    }

    private fun isReducedMotion(): Boolean = try {
        android.provider.Settings.Global.getFloat(
            contentResolver,
            android.provider.Settings.Global.ANIMATOR_DURATION_SCALE, 1f
        ) == 0f
    } catch (e: Exception) { false }

    private fun requestNotificationPermissionIfNeeded() {
        if (notificationPermissionRequested || activityDestroyed) return
        notificationPermissionRequested = true
        if (Build.VERSION.SDK_INT >= 33 &&
            checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        }
    }

    private fun dismissSplash(force: Boolean = false) {
        if (splashDismissed) return
        val overlay = splashOverlay
        if (overlay == null) {
            splashDismissed = true
            requestNotificationPermissionIfNeeded()
            return
        }
        val elapsed = android.os.SystemClock.elapsedRealtime() - splashShownAtMs
        if (!force && elapsed < SPLASH_MIN_MS) {
            handler.postDelayed({ dismissSplash(false) }, SPLASH_MIN_MS - elapsed)
            return
        }
        splashDismissed = true
        splashOverlay = null
        val finish = {
            (overlay.parent as? android.view.ViewGroup)?.removeView(overlay)
            requestNotificationPermissionIfNeeded()
        }
        if (isReducedMotion()) finish()
        else overlay.animate().alpha(0f).setDuration(220).withEndAction(finish).start()
    }

    private fun buildSplashOverlay(dark: Boolean): android.view.View {
        val density = resources.displayMetrics.density
        fun dp(v: Int) = (v * density).toInt()
        val bg = if (dark) DARK_BG else LIGHT_BG
        val fg = if (dark) android.graphics.Color.rgb(242, 244, 244)
            else android.graphics.Color.rgb(22, 24, 26)
        val muted = if (dark) android.graphics.Color.rgb(167, 173, 176)
            else android.graphics.Color.rgb(85, 90, 94)
        val column = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            gravity = android.view.Gravity.CENTER
        }
        column.addView(android.widget.ImageView(this).apply {
            setImageResource(R.mipmap.ic_launcher)
            contentDescription = "Aoi"
        }, android.widget.LinearLayout.LayoutParams(dp(104), dp(104)))
        column.addView(android.widget.TextView(this).apply {
            text = "Aoi"
            textSize = 30f
            setTextColor(fg)
            typeface = android.graphics.Typeface.create(
                android.graphics.Typeface.DEFAULT, android.graphics.Typeface.BOLD)
            gravity = android.view.Gravity.CENTER
        }, android.widget.LinearLayout.LayoutParams(
            android.widget.LinearLayout.LayoutParams.WRAP_CONTENT,
            android.widget.LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(18) })
        column.addView(android.widget.TextView(this).apply {
            text = "多音源音乐播放器"
            textSize = 14f
            setTextColor(muted)
            gravity = android.view.Gravity.CENTER
        }, android.widget.LinearLayout.LayoutParams(
            android.widget.LinearLayout.LayoutParams.WRAP_CONTENT,
            android.widget.LinearLayout.LayoutParams.WRAP_CONTENT).apply { topMargin = dp(6) })
        return android.widget.FrameLayout(this).apply {
            setBackgroundColor(bg)
            isClickable = true
            addView(column, android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.WRAP_CONTENT,
                android.widget.FrameLayout.LayoutParams.WRAP_CONTENT,
                android.view.Gravity.CENTER))
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        CrashLog.install(this) // 0.39 本地崩溃捕获（不上传）

        val assetLoader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .build()

        val shellPrefs = getSharedPreferences("sonic_shell", MODE_PRIVATE)
        val darkTheme = shellPrefs.getBoolean("theme_dark", false)
        val themeBg = if (darkTheme) DARK_BG else LIGHT_BG
        window.statusBarColor = themeBg
        window.navigationBarColor = themeBg
        webView = WebView(this).apply { setBackgroundColor(themeBg) }
        // 系统栏 inset：内容不再钻到状态栏/导航栏底下（浅色主题下尤其明显）
        val root = android.widget.FrameLayout(this).apply {
            // 0.31：首帧即用原生持久化主题色，消除深色冷启动白屏
            setBackgroundColor(themeBg)
        }
        rootLayout = root
        root.addView(
            webView,
            android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT
            )
        )
        if (savedInstanceState == null && !splashShownInProcess) {
            splashShownInProcess = true
            splashShownAtMs = android.os.SystemClock.elapsedRealtime()
            val overlay = buildSplashOverlay(darkTheme)
            splashOverlay = overlay
            root.addView(overlay, android.widget.FrameLayout.LayoutParams(
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT,
                android.widget.FrameLayout.LayoutParams.MATCH_PARENT))
            handler.postDelayed({
                if (!firstContentReady && !activityDestroyed) {
                    android.widget.Toast.makeText(
                        this, "加载较慢，已进入 Aoi", android.widget.Toast.LENGTH_SHORT).show()
                }
                dismissSplash(force = true)
            }, SPLASH_TIMEOUT_MS)
        } else {
            splashDismissed = true
            handler.post { requestNotificationPermissionIfNeeded() }
        }
        root.setOnApplyWindowInsetsListener { view, insets ->
            if (android.os.Build.VERSION.SDK_INT >= 30) {
                val bars = insets.getInsets(
                    android.view.WindowInsets.Type.systemBars()
                )
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
            } else {
                @Suppress("DEPRECATION")
                view.setPadding(
                    insets.systemWindowInsetLeft, insets.systemWindowInsetTop,
                    insets.systemWindowInsetRight, insets.systemWindowInsetBottom
                )
            }
            insets
        }
        setContentView(root)
        registerAudioRouteCallback()

        webView.settings.apply {
            javaScriptEnabled = true
            domStorageEnabled = true
            mediaPlaybackRequiresUserGesture = false
            allowFileAccess = false
            allowContentAccess = true
            // 0.13 收紧：主页面是 https 伪源，混合内容一律禁止；
            // 自定义音源请用 https（http 局域网源不再支持，见 docs 0.13 章）。
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            cacheMode = WebSettings.LOAD_DEFAULT
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)

        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
                view: WebView,
                request: WebResourceRequest
            ): WebResourceResponse? {
                val url = request.url
                // 原生音源接口：/api/qqmusic/* 由 Kotlin 层直连上游后喂回 UI
                if (url.host == "appassets.androidplatform.net" &&
                    url.path?.startsWith("/api/qqmusic/") == true
                ) {
                    val json = QqMusicSource.handle(this@MainActivity, url)
                    return WebResourceResponse(
                        "application/json", "utf-8",
                        json.byteInputStream(Charsets.UTF_8)
                    )
                }
                // 网易云原生源：/api/netease/* 同样直连上游（未登录可搜/播免费曲）
                if (url.host == "appassets.androidplatform.net" &&
                    url.path?.startsWith("/api/netease/") == true
                ) {
                    val json = NeteaseSource.handle(this@MainActivity, url)
                    return WebResourceResponse(
                        "application/json", "utf-8",
                        json.byteInputStream(Charsets.UTF_8)
                    )
                }
                // 波点原生源（未登录版）：/api/bodian/* 直连 bd-api.kuwo.cn
                if (url.host == "appassets.androidplatform.net" &&
                    url.path?.startsWith("/api/bodian/") == true
                ) {
                    val json = BodianSource.handle(this@MainActivity, url)
                    return WebResourceResponse(
                        "application/json", "utf-8",
                        json.byteInputStream(Charsets.UTF_8)
                    )
                }
                // 酷我原生源（公开接口，兜底/聚合）：/api/kuwo/* 直连 search/antiserver.kuwo.cn
                if (url.host == "appassets.androidplatform.net" &&
                    url.path?.startsWith("/api/kuwo/") == true
                ) {
                    val json = KuwoSource.handle(this@MainActivity, url)
                    return WebResourceResponse(
                        "application/json", "utf-8",
                        json.byteInputStream(Charsets.UTF_8)
                    )
                }
                // MusicFree 插件接口：/api/plugins/list 与 /api/plugin/{id}/{search|media|lyric}
                // 插件脚本在隔离沙箱运行，UI 不直接执行插件代码。
                if (url.host == "appassets.androidplatform.net" &&
                    (url.path?.startsWith("/api/plugin/") == true ||
                        url.path == "/api/plugins/list")
                ) {
                    val json = PluginRuntime.handleApi(this@MainActivity, url)
                    return WebResourceResponse(
                        "application/json", "utf-8",
                        json.byteInputStream(Charsets.UTF_8)
                    )
                }
                return assetLoader.shouldInterceptRequest(url)
            }

            override fun onReceivedError(
                view: WebView,
                request: WebResourceRequest,
                error: android.webkit.WebResourceError
            ) {
                if (request.isForMainFrame) {
                    runOnUiThread {
                        android.widget.Toast.makeText(
                            this@MainActivity, "页面加载失败，请重试",
                            android.widget.Toast.LENGTH_SHORT).show()
                        dismissSplash(force = true)
                    }
                }
            }

            override fun shouldOverrideUrlLoading(
                view: WebView,
                request: WebResourceRequest
            ): Boolean {
                val url = request.url
                if (url.host == "appassets.androidplatform.net") return false
                // 外部链接交给系统浏览器；音源登录页在第二阶段改为应用内处理。
                if (url.scheme == "http" || url.scheme == "https") {
                    startActivity(Intent(Intent.ACTION_VIEW, url))
                    return true
                }
                return false
            }
        }
        webView.webChromeClient = object : WebChromeClient() {
            override fun onConsoleMessage(message: ConsoleMessage): Boolean {
                Log.d(TAG, "web: ${message.message()} (${message.sourceId()}:${message.lineNumber()})")
                return true
            }

            override fun onShowFileChooser(
                view: WebView,
                callback: ValueCallback<Array<Uri>>,
                params: FileChooserParams
            ): Boolean {
                fileChooserCallback?.onReceiveValue(null)
                fileChooserCallback = callback
                val intent = params.createIntent().apply {
                    addCategory(Intent.CATEGORY_OPENABLE)
                }
                return try {
                    @Suppress("DEPRECATION")
                    startActivityForResult(intent, REQ_FILE_CHOOSER)
                    true
                } catch (e: Exception) {
                    fileChooserCallback = null
                    false
                }
            }
        }

        // 预置可信插件：按清单哈希校验后安装（已装跳过），默认启用
        Thread { PluginStore.installPresets(this) }.start()

        // 版本升级后清 WebView 缓存，避免旧版 CSS/JS 被 LOAD_DEFAULT 缓存住。
        // 0.31：clearCache 须在 UI 线程，延后到 onCreate 之后、loadUrl 之前执行，
        // 启动 overlay 覆盖这段时间，不阻塞首帧。
        val prefs = shellPrefs
        val versionCode = try {
            packageManager.getPackageInfo(packageName, 0).lastUpdateTime
        } catch (e: Exception) { 0L }
        val cacheStale = prefs.getLong("cache_version", 0L) != versionCode

        webView.addJavascriptInterface(SonicBridge(), "SonicNative")
        UpdateManager.listener = { json ->
            runOnUiThread {
                webView.evaluateJavascript(
                    "window.__sonicUpdateEvent && window.__sonicUpdateEvent(" + JSONObject.quote(json.toString()) + ")", null)
            }
        }
        handler.post {
            if (activityDestroyed) return@post
            if (cacheStale) {
                webView.clearCache(true)
                prefs.edit().putLong("cache_version", versionCode).apply()
                Log.i(TAG, "webview cache cleared for version $versionCode")
            }
            webView.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")
        }

        connectController()
        PlaybackService.commandListener = { command ->
            runOnUiThread {
                webView.evaluateJavascript(
                    "window.__sonicNativeCommand && window.__sonicNativeCommand('$command')",
                    null
                )
            }
        }
        handler.post(timeTicker)
    }

    private fun connectController() {
        val token = SessionToken(this, ComponentName(this, PlaybackService::class.java))
        val future = MediaController.Builder(this, token).buildAsync()
        controllerFuture = future
        future.addListener({
            try {
                val built = future.get()
                if (activityDestroyed) {
                    // Activity 已销毁：立即释放，不挂监听、不赋给已销毁实例
                    built.release()
                    return@addListener
                }
                controller = built.also { it.addListener(playerListener) }
                cachedReady = true
                // Activity/WebView 重建时原生可能仍在播：同步状态给 JS 对齐队列（0.15）
                val c = controller
                if (c != null && c.mediaItemCount > 0) {
                    cachedHasItem = true
                    cachedPlaying = c.isPlaying
                    cachedMediaId = c.currentMediaItem?.mediaId ?: ""
                    cachedPositionMs = c.currentPosition
                    if (c.duration > 0) cachedDurationMs = c.duration
                    sendEvent("sync", c.currentPosition, c.duration)
                }
                // 0.20 T4：先探测 COMMAND_SET_SPEED_AND_PITCH 是否可用（P1-9）
                cachedSpeedSupported =
                    built.isCommandAvailable(Player.COMMAND_SET_SPEED_AND_PITCH)
                cachedSpeed = built.playbackParameters.speed
                Log.i(TAG, "speed command available=$cachedSpeedSupported speed=$cachedSpeed")
                Log.d(TAG, "MediaController connected")
            } catch (e: Exception) {
                Log.e(TAG, "MediaController connect failed", e)
            }
        }, MoreExecutors.directExecutor())
    }

    @Volatile private var loadStartElapsedMs = 0L
    @Volatile private var loadSourceLabel = ""

    private val playerListener = object : Player.Listener {
        override fun onIsPlayingChanged(isPlaying: Boolean) {
            cachedPlaying = isPlaying
            if (isPlaying && loadStartElapsedMs > 0L) {
                // 切歌出声延迟：bridge load -> ExoPlayer 真正出声（0.12 优化前后对比用）
                Log.i(TAG, "start latency ${android.os.SystemClock.elapsedRealtime() - loadStartElapsedMs}ms source=$loadSourceLabel")
                loadStartElapsedMs = 0L
            }
            val c = controller ?: return
            sendEvent(if (isPlaying) "playing" else "paused", c.currentPosition, c.duration)
        }

        override fun onPlaybackStateChanged(playbackState: Int) {
            val c = controller ?: return
            when (playbackState) {
                Player.STATE_BUFFERING -> sendEvent("buffering", c.currentPosition, c.duration)
                Player.STATE_ENDED -> sendEvent("ended", c.currentPosition, c.duration)
                Player.STATE_READY -> if (c.isPlaying) {
                    sendEvent("playing", c.currentPosition, c.duration)
                }
            }
        }

        override fun onPlaybackParametersChanged(
            playbackParameters: androidx.media3.common.PlaybackParameters
        ) {
            cachedSpeed = playbackParameters.speed
            val c = controller ?: return
            sendEvent("speed", c.currentPosition, c.duration)
        }

        override fun onTracksChanged(tracks: androidx.media3.common.Tracks) {
            updateCachedFormat()
        }

        override fun onMediaItemTransition(
            mediaItem: MediaItem?, reason: Int
        ) {
            cachedFormatJson = ""
        }

        override fun onPlayerError(error: PlaybackException) {
            cachedFormatJson = ""

            // 定位 Source error 用：错误码 + 原因类名（不记录完整 URL/查询串）
            Log.e(
                TAG,
                "playback error code=${error.errorCode} name=${error.errorCodeName} " +
                    "cause=${error.cause?.javaClass?.simpleName} " +
                    "causeMsg=${error.cause?.message?.take(160)}"
            )
            // 0.30 结构化错误：code/causeClass 独立字段传 JS，causeMsg 只进原生日志不落盘
            val jsCode = when {
                error.errorCodeName.contains("NETWORK") || error.errorCodeName.contains("IO_") -> "MEDIA_NETWORK"
                error.errorCodeName.contains("DECOD") || error.errorCodeName.contains("PARSING") -> "MEDIA_DECODE"
                error.errorCodeName.contains("UNSUPPORTED") || error.errorCodeName.contains("FORMAT") -> "MEDIA_UNSUPPORTED"
                else -> "MEDIA_ERROR"
            }
            sendEvent(
                "error", 0, 0,
                "播放失败（${error.errorCodeName}）",
                jsCode, error.errorCodeName, error.cause?.javaClass?.simpleName ?: ""
            )
        }
    }

    /** 0.16：从 controller 当前轨提取音频格式（mime/编码/采样率/声道/码率）缓存供诊断页。 */
    private fun updateCachedFormat() {
        // 0.17.1：先清旧值，无选中音轨/异常时诊断页显示未知，不冒充上一首
        cachedFormatJson = ""
        val c = controller ?: return
        try {
            for (group in c.currentTracks.groups) {
                if (group.type != androidx.media3.common.C.TRACK_TYPE_AUDIO) continue
                for (i in 0 until group.length) {
                    if (!group.isTrackSelected(i)) continue
                    val f = group.getTrackFormat(i)
                    cachedFormatJson = JSONObject()
                        .put("mime", f.sampleMimeType ?: "")
                        .put("codecs", f.codecs ?: "")
                        .put("sampleRate", if (f.sampleRate > 0) f.sampleRate else 0)
                        .put("channels", if (f.channelCount > 0) f.channelCount else 0)
                        .put("bitrate", if (f.bitrate > 0) f.bitrate else 0)
                        .toString()
                    return
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "format cache failed: ${e.message}")
        }
    }

    /** 0.16：输出设备增减（蓝牙连接/断开等）实时通知 JS，诊断页刷新路由显示。 */
    private fun registerAudioRouteCallback() {
        val am = getSystemService(AUDIO_SERVICE) as? AudioManager ?: return
        val cb = object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) {
                sendEvent("route", 0, 0)
            }
            override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) {
                sendEvent("route", 0, 0)
            }
        }
        audioDeviceCallback = cb
        am.registerAudioDeviceCallback(cb, handler)
    }

    /** 当前输出设备（0.26）：API33+ 预计路由，否则推断。已移除 getAudioDeviceInfo()
     *  （API31 才有且从未填充，旧代码 API28-30 会抛 NoSuchMethodError 崩溃，P0-1）。 */
    private fun currentOutputDevice(): JSONObject {
        val r = OutputDeviceResolver.inferred(this)
        return JSONObject().put("type", r.type).put("name", r.name)
            .put("routed", r.confidence == "expected").put("confidence", r.confidence)
            .put("profileKey", r.key).put("identityUnstable", r.unstable)
    }

    private fun sendEvent(
        type: String, positionMs: Long, durationMs: Long, message: String? = null,
        code: String? = null, nativeCode: String? = null, causeClass: String? = null
    ) {
        if (positionMs > 0) cachedPositionMs = positionMs
        if (durationMs > 0) cachedDurationMs = durationMs
        val json = JSONObject().apply {
            put("type", type)
            // 0.15：回传 load 序号与当前曲目，JS 丢弃过期事件/恢复对齐
            put("seq", currentLoadSeq)
            put("hasItem", cachedHasItem)
            put("mediaId", cachedMediaId)
            put("playing", cachedPlaying)
            put("speed", cachedSpeed.toDouble())
            put("position", if (positionMs > 0) positionMs / 1000.0 else 0.0)
            put("duration", if (durationMs > 0) durationMs / 1000.0 else 0.0)
            if (message != null) put("message", message)
            if (code != null) put("code", code)
            if (nativeCode != null) put("nativeCode", nativeCode)
            if (causeClass != null) put("causeClass", causeClass)
        }
        val script = "window.__sonicNativeEvent && window.__sonicNativeEvent($json)"
        runOnUiThread { webView.evaluateJavascript(script, null) }
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        @Suppress("DEPRECATION")
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == REQ_NETEASE_LOGIN) {
            webView.evaluateJavascript(
                "window.__sonicNeteaseLoginChanged && window.__sonicNeteaseLoginChanged()",
                null
            )
        }
        if (requestCode == REQ_BODIAN_LOGIN) {
            webView.evaluateJavascript(
                "window.__sonicBodianLoginChanged && window.__sonicBodianLoginChanged()",
                null
            )
        }
        if (requestCode == REQ_QQ_LOGIN) {
            // 登录页返回后刷新 UI 的 QQ 状态（不重载页面，保队列）
            webView.evaluateJavascript(
                "window.__sonicQqLoginChanged && window.__sonicQqLoginChanged()",
                null
            )
        }
        if (requestCode == REQ_BACKUP_EXPORT) {
            val content = pendingBackupExport
            pendingBackupExport = null
            var ok = false
            var message = "已取消导出"
            if (resultCode == RESULT_OK && data?.data != null && content != null) {
                try {
                    contentResolver.openOutputStream(data.data!!)?.use {
                        it.write(content.toByteArray(Charsets.UTF_8))
                    } ?: throw IllegalStateException("无法打开目标文件")
                    ok = true; message = "备份已导出"
                } catch (e: Exception) { message = "导出失败：${e.message}" }
            }
            val payload = JSONObject().put("ok", ok).put("message", message)
            webView.evaluateJavascript(
                "window.__sonicBackupResult && window.__sonicBackupResult($payload)", null
            )
        }
        if (requestCode == REQ_BACKUP_IMPORT) {
            var payload = JSONObject().put("ok", false).put("message", "已取消导入")
            if (resultCode == RESULT_OK && data?.data != null) {
                payload = try {
                    val bytes = contentResolver.openInputStream(data.data!!)?.use { input ->
                        val buf = ByteArray(BACKUP_MAX_BYTES + 1)
                        var total = 0
                        while (true) {
                            val n = input.read(buf, total, buf.size - total)
                            if (n < 0) break
                            total += n
                            require(total <= BACKUP_MAX_BYTES) { "备份文件超过 10MB 上限" }
                        }
                        buf.copyOf(total)
                    } ?: throw IllegalStateException("无法打开备份文件")
                    JSONObject().put("ok", true)
                        .put("text", String(bytes, Charsets.UTF_8))
                } catch (e: Exception) {
                    JSONObject().put("ok", false).put("message", "读取备份失败：${e.message}")
                }
            }
            webView.evaluateJavascript(
                "window.__sonicBackupImported && window.__sonicBackupImported($payload)", null
            )
        }
        if (requestCode == REQ_FILE_CHOOSER) {
            val uris = WebChromeClient.FileChooserParams.parseResult(resultCode, data)
            fileChooserCallback?.onReceiveValue(uris)
            fileChooserCallback = null
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQ_LOCAL_MEDIA) {
            webView.evaluateJavascript(
                "window.__sonicLocalMediaChanged && window.__sonicLocalMediaChanged()",
                null
            )
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        // 返回栈由 JS 自管（0.9.1）：弹窗/菜单/队列/播放页优先关闭，
        // 其次回上一页面；JS 未消费（主页面根）才退到后台，音乐继续播放。
        webView.evaluateJavascript(
            "window.__sonicHandleBack ? window.__sonicHandleBack() : false"
        ) { result ->
            if (result != "true") moveTaskToBack(true)
        }
    }

    override fun onDestroy() {
        activityDestroyed = true
        controllerFuture?.cancel(true)
        controllerFuture = null
        importFutures.values.forEach { it.cancel(true) }
        importFutures.clear()
        importPool.shutdownNow()
        handler.removeCallbacks(timeTicker)
        audioDeviceCallback?.let {
            (getSystemService(AUDIO_SERVICE) as? AudioManager)
                ?.unregisterAudioDeviceCallback(it)
        }
        audioDeviceCallback = null
        if (PlaybackService.commandListener != null) {
            PlaybackService.commandListener = null
        }
        controller?.removeListener(playerListener)
        controller?.release()
        controller = null
        // 0.16.2（Qoder 调用地图核对）：shutdownAll 此前无调用点。仅在
        // Activity 真正结束（isFinishing，如划掉任务/系统回收界面）时销毁
        // 全部插件沙箱——此时 JS 队列已随 WebView 消失，沙箱无调用方，
        // 留着只占 WebView 内存；配置变化重建（isFinishing=false）保留
        // 沙箱复用，避免重载插件。后台播放由 PlaybackService 独立维持，
        // 不受影响（当前曲继续播，切歌本就依赖 JS 队列）。
        if (isFinishing) PluginRuntime.shutdownAll()
        webView.destroy()
        super.onDestroy()
    }

    /** JS -> 原生桥。所有方法在 JS 线程调用，统一切回主线程操作 controller。 */
    inner class SonicBridge {

        @JavascriptInterface
        fun isNative(): Boolean = true

        @JavascriptInterface
        fun platform(): String = "android"

        /** 触感反馈（0.9）：切歌/收藏/长按/拖拽吸附，失败静默 */
        @JavascriptInterface
        fun vibrate(ms: Int) {
            try {
                val dur = ms.coerceIn(1, 120).toLong()
                val vib = if (android.os.Build.VERSION.SDK_INT >= 31) {
                    (getSystemService(android.content.Context.VIBRATOR_MANAGER_SERVICE)
                        as android.os.VibratorManager).defaultVibrator
                } else {
                    @Suppress("DEPRECATION")
                    getSystemService(android.content.Context.VIBRATOR_SERVICE) as android.os.Vibrator
                }
                vib.vibrate(android.os.VibrationEffect.createOneShot(
                    dur, android.os.VibrationEffect.DEFAULT_AMPLITUDE))
            } catch (e: Exception) { /* 无震动硬件/权限时静默 */ }
        }

        /** 深浅色同步到系统栏：浅色白底黑图标，深色黑底白图标。 */
                @JavascriptInterface
        fun onFirstContentReady() {
            if (firstContentReady) return
            firstContentReady = true
            runOnUiThread { dismissSplash(false) }
        }

        @JavascriptInterface
        fun isReducedMotion(): Boolean = this@MainActivity.isReducedMotion()

        @JavascriptInterface
        fun setTheme(dark: Boolean) {
            // 0.31：持久化到原生，下次冷启动首帧即选对启动页/根背景色
            getSharedPreferences("sonic_shell", MODE_PRIVATE)
                .edit().putBoolean("theme_dark", dark).apply()
            runOnUiThread {
                val bg = if (dark) DARK_BG else LIGHT_BG
                window.statusBarColor = bg
                window.navigationBarColor = bg
                val controller = androidx.core.view.WindowCompat
                    .getInsetsController(window, window.decorView)
                controller.isAppearanceLightStatusBars = !dark
                controller.isAppearanceLightNavigationBars = !dark
                webView.setBackgroundColor(bg)
                rootLayout?.setBackgroundColor(bg)
            }
        }

        /**
         * 加载并（可选）播放一首。json:
         * {url, id, title, artist, album, artwork, autoplay, volume}
         * url 支持 https/http/data:（Demo 与本地文件的 blob: 由 JS 转 data: 传入）。
         */
        @JavascriptInterface
        fun load(json: String) {
            val obj = try {
                JSONObject(json)
            } catch (e: Exception) {
                Log.e(TAG, "bridge load: bad json", e)
                return
            }
            val url = obj.optString("url")
            if (url.isEmpty()) return
            // 0.15 切歌竞态：序号小于已下发最大值的 load 是过期请求，直接丢弃
            val seq = obj.optLong("seq", 0L)
            if (seq > 0 && seq < currentLoadSeq) {
                Log.w(TAG, "bridge load stale seq=$seq current=$currentLoadSeq, dropped")
                return
            }
            if (seq > currentLoadSeq) currentLoadSeq = seq
            // 0.38 封面私网校验（后台 DNS，失败只丢封面不影响播放）+
            // 当前曲插件「允许局域网」透传播放流守卫
            val srcLabel = obj.optString("source")
            PlaybackService.currentAllowPrivate =
                if (srcLabel.startsWith("plugin:"))
                    PluginStore.allowPrivateNetwork(this@MainActivity, srcLabel.removePrefix("plugin:"))
                else false
            val artworkUrl = obj.optString("artwork")
            if (artworkUrl.startsWith("http") && !PlaybackService.currentAllowPrivate) {
                Thread {
                    val ok = try {
                        PluginNetGuard.checkPublicHost(Uri.parse(artworkUrl).host ?: ""); true
                    } catch (_: Exception) { false }
                    if (!ok) Log.w(TAG, "artwork dropped: private host")
                    loadOnUi(obj, seq, if (ok) artworkUrl else "")
                }.start()
                return
            }
            loadOnUi(obj, seq, artworkUrl)
        }

        private fun loadOnUi(obj: JSONObject, seq: Long, artworkUrl: String) {
            val url = obj.optString("url")
            runOnUiThread {
                if (seq > 0 && seq < currentLoadSeq) return@runOnUiThread // 排队期间已被更新的 load 超过
                val c = controller ?: run {
                    Log.w(TAG, "bridge load before controller ready, retrying")
                    handler.postDelayed({ loadOnUi(obj, seq, artworkUrl) }, 300)
                    return@runOnUiThread
                }
                val metadata = MediaMetadata.Builder()
                    .setTitle(obj.optString("title", "未知曲目"))
                    .setArtist(obj.optString("artist", "未知艺人"))
                    .setAlbumTitle(obj.optString("album", ""))
                    .apply {
                        if (artworkUrl.startsWith("http")) setArtworkUri(Uri.parse(artworkUrl))
                    }
                    .build()
                val item = MediaItem.Builder()
                    .setUri(url)
                    .setMediaId(obj.optString("id", url))
                    .setMediaMetadata(metadata)
                    .build()
                // 插件源（如 B站）取链可能带 Referer 等请求头，交给播放服务的数据源层
                val headersObj = obj.optJSONObject("headers")
                if (headersObj != null) {
                    val map = mutableMapOf<String, String>()
                    for (k in headersObj.keys()) map[k] = headersObj.optString(k)
                    if (map.isNotEmpty()) PlaybackService.putStreamHeaders(url, map)
                }
                // 定位用日志：只记音源/档位/host/扩展名，不记完整 URL 与查询串
                val uri = Uri.parse(url)
                Log.i(
                    TAG,
                    "load source=${obj.optString("source")} " +
                        "quality=${obj.optString("quality")} " +
                        "host=${uri.host ?: uri.scheme} " +
                        "ext=${uri.lastPathSegment?.substringAfterLast('.', "")}"
                )
                cachedFormatJson = ""
                cachedHasItem = true
                cachedMediaId = obj.optString("id", url)
                cachedPositionMs = 0L
                cachedDurationMs = 0L
                loadStartElapsedMs = android.os.SystemClock.elapsedRealtime()
                loadSourceLabel = obj.optString("source")
                val startMs = obj.optLong("startPositionMs", 0L)
                // 0.28 响度：曲目键=source:sourceId（换源不复用缓存），时长供覆盖率
                PlaybackService.loudnessProcessor?.onTrack(
                    obj.optString("loudnessKey"), obj.optLong("durationMs", 0L), startMs
                )
                if (startMs > 0) c.setMediaItem(item, startMs) else c.setMediaItem(item)
                c.prepare()
                // 0.20 T3：load 只传用户基值给单写入点，绝不直写 controller.volume
                if (obj.has("volume")) {
                    PlaybackService.setUserVolume(obj.optDouble("volume", 0.8).toFloat())
                }
                // 0.20 T5：睡眠上下文（repeat/是否末首/shuffle）随 load 更新
                PlaybackService.activeService?.updateSleepContext(
                    obj.optString("repeat", "off"),
                    obj.optBoolean("isLast", false),
                    obj.optBoolean("shuffle", false)
                )
                // 0.20 T4：切歌保持倍速（ExoPlayer 一般保留，仍显式重套实际值）
                if (cachedSpeed != 1f && cachedSpeedSupported == true &&
                    c.isCommandAvailable(Player.COMMAND_SET_SPEED_AND_PITCH)
                ) {
                    c.setPlaybackSpeed(cachedSpeed)
                }
                // 0.20 P0-1：停止锁存期间自动 load 不出声；手动 load 清锁存
                val blocked = PlaybackService.activeService
                    ?.consumeAutoplayBlocked(obj.optBoolean("auto", false)) ?: false
                c.playWhenReady = obj.optBoolean("autoplay", true) && !blocked
            }
        }

        @JavascriptInterface
        fun play() {
            runOnUiThread { controller?.play() }
        }

        @JavascriptInterface
        fun pause() {
            runOnUiThread { controller?.pause() }
        }

        @JavascriptInterface
        fun seekTo(positionMs: Long) {
            PlaybackService.loudnessProcessor?.onSeek(positionMs.coerceAtLeast(0))
            runOnUiThread { controller?.seekTo(positionMs.coerceAtLeast(0)) }
        }

        /* -------- 0.28 响度均衡 -------- */

        @JavascriptInterface
        fun loudnessState(): String =
            (PlaybackService.loudnessProcessor?.stateJson()
                ?: JSONObject().put("supported", false)).toString()

        @JavascriptInterface
        fun loudnessSetEnabled(enabled: Boolean): String =
            (PlaybackService.loudnessProcessor?.setEnabled(enabled)
                ?: JSONObject().put("supported", false)).toString()

        @JavascriptInterface
        fun loudnessSetStrength(strength: String): String =
            (PlaybackService.loudnessProcessor?.setStrength(strength)
                ?: JSONObject().put("supported", false)).toString()

        @JavascriptInterface
        fun loudnessClearCache(): String =
            (PlaybackService.loudnessProcessor?.clearCache()
                ?: JSONObject().put("supported", false)).toString()

        /** 0.20 T3：只传用户基值，实际音量由服务单写入点 userBase×fade 决定。 */
        @JavascriptInterface
        fun setVolume(volume: Double) {
            runOnUiThread { PlaybackService.setUserVolume(volume.toFloat()) }
        }

        /* -------- 0.20 睡眠定时 / 倍速 -------- */

        private fun sleepUnsupported(): String = JSONObject()
            .put("supported", false).put("mode", "off").put("latch", false)
            .put("error", "播放服务未启动").toString()

        /** 设置睡眠：json {mode:off|timer|endTrack|endQueue, minutes, repeat, isLast, shuffle} */
        @JavascriptInterface
        fun sleepSet(json: String): String {
            val obj = try { JSONObject(json) } catch (e: Exception) { return sleepUnsupported() }
            val svc = PlaybackService.activeService ?: return sleepUnsupported()
            // 服务状态机只在主线程改；桥线程同步返回需等主线程执行完
            var result = sleepUnsupported()
            val latch = java.util.concurrent.CountDownLatch(1)
            runOnUiThread {
                result = svc.setSleep(
                    obj.optString("mode", "off"),
                    obj.optInt("minutes", 0),
                    obj.optString("repeat", "off"),
                    obj.optBoolean("isLast", false),
                    obj.optBoolean("shuffle", false)
                ).toString()
                latch.countDown()
            }
            latch.await(2, java.util.concurrent.TimeUnit.SECONDS)
            return result
        }

        @JavascriptInterface
        fun sleepState(): String =
            PlaybackService.activeService?.sleepStateJson()?.toString() ?: sleepUnsupported()

        @JavascriptInterface
        fun sleepCancel(): String {
            val svc = PlaybackService.activeService ?: return sleepUnsupported()
            var result = sleepUnsupported()
            val latch = java.util.concurrent.CountDownLatch(1)
            runOnUiThread { result = svc.cancelSleep().toString(); latch.countDown() }
            latch.await(2, java.util.concurrent.TimeUnit.SECONDS)
            return result
        }

        @JavascriptInterface
        fun sleepExtend(minutes: Int): String {
            val svc = PlaybackService.activeService ?: return sleepUnsupported()
            var result = sleepUnsupported()
            val latch = java.util.concurrent.CountDownLatch(1)
            runOnUiThread { result = svc.extendSleep(minutes).toString(); latch.countDown() }
            latch.await(2, java.util.concurrent.TimeUnit.SECONDS)
            return result
        }

        @JavascriptInterface
        fun sleepClearLatch() {
            runOnUiThread { PlaybackService.activeService?.clearStopLatch() }
        }

        /** 音量实际值（验证单写入点用）：{userBase, fade, finalVolume} */
        @JavascriptInterface
        fun volumeState(): String {
            val st = PlaybackService.activeService?.sleepStateJson() ?: return sleepUnsupported()
            return JSONObject()
                .put("userBase", st.optDouble("userBase"))
                .put("fade", st.optDouble("fade"))
                .put("finalVolume", st.optDouble("finalVolume"))
                .toString()
        }

        /**
         * 倍速：先 isCommandAvailable 探测，可用才 setPlaybackSpeed，
         * 回传实际速度；不可用如实 supported=false，不假装成功（P1-9）。
         */
        @JavascriptInterface
        fun setSpeed(rate: Double): String {
            var result = JSONObject().put("supported", false)
                .put("speed", cachedSpeed.toDouble()).put("requested", rate)
                .put("error", "播放器未就绪").toString()
            val latch = java.util.concurrent.CountDownLatch(1)
            runOnUiThread {
                val c = controller
                if (c != null) {
                    val available = c.isCommandAvailable(Player.COMMAND_SET_SPEED_AND_PITCH)
                    cachedSpeedSupported = available
                    if (available) {
                        c.setPlaybackSpeed(rate.toFloat().coerceIn(0.25f, 4f))
                        cachedSpeed = c.playbackParameters.speed
                        Log.i(TAG, "setSpeed requested=$rate actual=$cachedSpeed")
                        result = JSONObject().put("supported", true)
                            .put("speed", cachedSpeed.toDouble()).put("requested", rate).toString()
                    } else {
                        Log.w(TAG, "setSpeed unsupported: COMMAND_SET_SPEED_AND_PITCH unavailable")
                        result = JSONObject().put("supported", false)
                            .put("speed", c.playbackParameters.speed.toDouble())
                            .put("requested", rate)
                            .put("error", "当前播放器不支持倍速").toString()
                    }
                }
                latch.countDown()
            }
            latch.await(2, java.util.concurrent.TimeUnit.SECONDS)
            return result
        }

        @JavascriptInterface
        fun speedState(): String = JSONObject()
            .put("supported", cachedSpeedSupported ?: false)
            .put("probed", cachedSpeedSupported != null)
            .put("speed", cachedSpeed.toDouble())
            .toString()

        @JavascriptInterface
        fun stop() {
            runOnUiThread {
                cachedFormatJson = ""
                cachedHasItem = false
                cachedMediaId = ""
                cachedPlaying = false
                PlaybackService.clearStreamHeaders()
                controller?.stop()
                controller?.clearMediaItems()
            }
        }

        // 0.34.1 自定义/平台令牌桥：本体存 Keystore 加密存储，settings 只留状态位。
        private fun validTokenId(id: String): Boolean =
            id.matches(Regex("^[A-Za-z0-9_-]{1,48}$"))

        @JavascriptInterface
        fun customTokenSet(id: String, token: String): Boolean =
            validTokenId(id) && CredentialStore.saveToken(this@MainActivity, id, token)

        @JavascriptInterface
        fun customTokenGet(id: String): String =
            if (validTokenId(id)) CredentialStore.token(this@MainActivity, id) else ""

        @JavascriptInterface
        fun customTokenHas(id: String): Boolean =
            validTokenId(id) && CredentialStore.hasToken(this@MainActivity, id)

        @JavascriptInterface
        fun customTokenClear(id: String): Boolean =
            validTokenId(id) && CredentialStore.clearToken(this@MainActivity, id)

        /** 打开 QQ 音乐应用内登录页（凭证只落 Keystore 加密存储，不经 JS）。 */
        @JavascriptInterface
        fun qqLogin() {
            runOnUiThread {
                @Suppress("DEPRECATION")
                startActivityForResult(
                    Intent(this@MainActivity, QqLoginActivity::class.java),
                    REQ_QQ_LOGIN
                )
            }
        }

        /** 退出 QQ 登录：清加密凭证 + WebView 中 QQ 域 Cookie。 */
        @JavascriptInterface
        fun qqLogout() {
            CredentialStore.clear(this@MainActivity, QqMusicSource.SOURCE_ID)
            runOnUiThread {
                val cm = CookieManager.getInstance()
                for (domain in listOf(
                    "https://y.qq.com", "https://u.y.qq.com",
                    "https://c.y.qq.com", "https://i.y.qq.com", "https://qq.com"
                )) {
                    cm.getCookie(domain)?.split(';')?.forEach { part ->
                        val name = part.substringBefore('=').trim()
                        if (name.isNotEmpty()) {
                            cm.setCookie(domain, "$name=; Max-Age=0; Path=/")
                        }
                    }
                }
                cm.flush()
                webView.evaluateJavascript(
                    "window.__sonicQqLoginChanged && window.__sonicQqLoginChanged()",
                    null
                )
            }
        }

        /** QQ 登录状态 JSON：{loggedIn, account(脱敏)}，不含任何票据。 */
        @JavascriptInterface
        fun qqStatus(): String = QqMusicSource.statusJson(this@MainActivity).toString()

        /** 打开网易云应用内登录页（凭证只落 Keystore 加密存储，不经 JS）。 */
        @JavascriptInterface
        fun neteaseLogin() {
            runOnUiThread {
                @Suppress("DEPRECATION")
                startActivityForResult(
                    Intent(this@MainActivity, NeteaseLoginActivity::class.java),
                    REQ_NETEASE_LOGIN
                )
            }
        }

        /** 退出网易云登录：清加密凭证 + WebView 中 163 域 Cookie。 */
        @JavascriptInterface
        fun neteaseLogout() {
            CredentialStore.clear(this@MainActivity, NeteaseSource.SOURCE_ID)
            runOnUiThread {
                val cm = CookieManager.getInstance()
                for (domain in listOf("https://music.163.com", "https://163.com")) {
                    cm.getCookie(domain)?.split(';')?.forEach { part ->
                        val name = part.substringBefore('=').trim()
                        if (name.isNotEmpty()) {
                            cm.setCookie(domain, "$name=; Max-Age=0; Path=/")
                        }
                    }
                }
                cm.flush()
                webView.evaluateJavascript(
                    "window.__sonicNeteaseLoginChanged && window.__sonicNeteaseLoginChanged()",
                    null
                )
            }
        }

        /** 网易云登录状态 JSON：{loggedIn}，不含任何票据。 */
        @JavascriptInterface
        fun neteaseStatus(): String = NeteaseSource.statusJson(this@MainActivity).toString()

        /** 打开波点扫码登录页（uid/token 只落 Keystore 加密存储，不经 JS）。 */
        @JavascriptInterface
        fun bodianLogin() {
            runOnUiThread {
                @Suppress("DEPRECATION")
                startActivityForResult(
                    Intent(this@MainActivity, BodianLoginActivity::class.java),
                    REQ_BODIAN_LOGIN
                )
            }
        }

        /** 退出波点登录：清加密凭证。 */
        @JavascriptInterface
        fun bodianLogout() {
            CredentialStore.clear(this@MainActivity, BodianSource.SOURCE_ID)
            runOnUiThread {
                webView.evaluateJavascript(
                    "window.__sonicBodianLoginChanged && window.__sonicBodianLoginChanged()",
                    null
                )
            }
        }

        /** 波点登录状态 JSON：{loggedIn, account(昵称)}，不含 uid/token。 */
        @JavascriptInterface
        fun bodianStatus(): String = BodianSource.statusJson(this@MainActivity).toString()

        /* -------- 本地曲库（MediaStore）-------- */

        private fun localMediaPermissionName(): String =
            if (Build.VERSION.SDK_INT >= 33) Manifest.permission.READ_MEDIA_AUDIO
            else Manifest.permission.READ_EXTERNAL_STORAGE

        @JavascriptInterface
        fun localMediaStatus(): String {
            val granted = checkSelfPermission(localMediaPermissionName()) ==
                PackageManager.PERMISSION_GRANTED
            return JSONObject()
                .put("permission", if (granted) "granted" else "denied")
                .toString()
        }

        @JavascriptInterface
        fun requestLocalMediaPermission() {
            runOnUiThread {
                requestPermissions(
                    arrayOf(localMediaPermissionName()), REQ_LOCAL_MEDIA
                )
            }
        }

        /** 扫描 MediaStore 音乐：{ok,tracks:[{id,title,artist,album,duration,uri}]} */
        @JavascriptInterface
        fun localMediaScan(): String {
            if (checkSelfPermission(localMediaPermissionName()) !=
                PackageManager.PERMISSION_GRANTED
            ) {
                return JSONObject().put("ok", false)
                    .put("error", "未授予音乐读取权限").toString()
            }
            val tracks = org.json.JSONArray()
            val projection = arrayOf(
                android.provider.MediaStore.Audio.Media._ID,
                android.provider.MediaStore.Audio.Media.TITLE,
                android.provider.MediaStore.Audio.Media.ARTIST,
                android.provider.MediaStore.Audio.Media.ALBUM,
                android.provider.MediaStore.Audio.Media.DURATION
            )
            contentResolver.query(
                android.provider.MediaStore.Audio.Media.EXTERNAL_CONTENT_URI,
                projection,
                "${android.provider.MediaStore.Audio.Media.IS_MUSIC} != 0 AND " +
                    "${android.provider.MediaStore.Audio.Media.DURATION} > 10000",
                null,
                "${android.provider.MediaStore.Audio.Media.TITLE} COLLATE NOCASE ASC"
            )?.use { cursor ->
                val idCol = cursor.getColumnIndexOrThrow(projection[0])
                val titleCol = cursor.getColumnIndexOrThrow(projection[1])
                val artistCol = cursor.getColumnIndexOrThrow(projection[2])
                val albumCol = cursor.getColumnIndexOrThrow(projection[3])
                val durationCol = cursor.getColumnIndexOrThrow(projection[4])
                while (cursor.moveToNext() && tracks.length() < 3000) {
                    val id = cursor.getLong(idCol)
                    tracks.put(
                        JSONObject()
                            .put("id", id.toString())
                            .put("title", cursor.getString(titleCol) ?: "未知曲目")
                            .put("artist", cursor.getString(artistCol) ?: "")
                            .put("album", cursor.getString(albumCol) ?: "")
                            .put("duration", (cursor.getLong(durationCol) / 1000).toInt())
                            .put(
                                "uri",
                                "content://media/external/audio/media/$id"
                            )
                    )
                }
            }
            Log.i(TAG, "local media scan: ${tracks.length()} tracks")
            return JSONObject().put("ok", true).put("tracks", tracks).toString()
        }

        /* -------- MusicFree 插件管理（导入扫描/确认/启停/移除） -------- */

        @JavascriptInterface
        fun pluginList(): String = PluginStore.list(this@MainActivity).toString()

        /** 扫描待导入脚本（粘贴/文件），返回扫描结果与 pendingId，不直接安装。 */
        @JavascriptInterface
        fun pluginScanImport(json: String): String {
            val obj = JSONObject(json)
            return PluginStore.prepareImport(
                obj.optString("text"),
                obj.optString("sourceLabel", "手动导入"),
                obj.optString("sourceUrl", "")
            ).toString()
        }

        /**
         * 打开官方外链播放器（0.17.1）：独立无桥 Activity，第三方页面
         * 永远接触不到 SonicNative。仅放行网易云官方 outchain 地址。
         */
        @JavascriptInterface
        fun openOutchain(url: String): Boolean {
            if (!OutchainActivity.isAllowedOutchainUrl(url)) return false
            runOnUiThread {
                if (activityDestroyed) return@runOnUiThread
                startActivity(
                    Intent(this@MainActivity, OutchainActivity::class.java)
                        .putExtra(OutchainActivity.EXTRA_URL, url)
                )
            }
            return true
        }

        /** 从 https 链接导入：原生下载+扫描，结果经 __sonicPluginImportScanned 回 UI。 */
        @JavascriptInterface
        fun pluginImportUrl(url: String) {
            // 0.17.1：有界池 + 同 URL 去重；Activity 销毁时取消，回调查生命周期
            if (importFutures.containsKey(url)) {
                val busy = PluginStore.errorJson(
                    "IMPORT_BUSY", "该链接正在导入中，请勿重复触发"
                )
                runOnUiThread {
                    if (!activityDestroyed) webView.evaluateJavascript(
                        "window.__sonicPluginImportScanned && " +
                            "window.__sonicPluginImportScanned($busy)", null
                    )
                }
                return
            }
            val self = arrayOfNulls<java.util.concurrent.Future<*>>(1)
            val task = Runnable {
                try {
                    val result = try {
                        val code = PluginStore.downloadScript(url)
                        PluginStore.prepareImport(code, "链接导入", url)
                    } catch (e: Exception) {
                        PluginStore.errorJson(
                            "IMPORT_DOWNLOAD_FAILED", (e.message ?: "下载失败").take(300)
                        )
                    }
                    runOnUiThread {
                        if (!activityDestroyed) webView.evaluateJavascript(
                            "window.__sonicPluginImportScanned && " +
                                "window.__sonicPluginImportScanned($result)",
                            null
                        )
                    }
                } finally {
                    self[0]?.let { importFutures.remove(url, it) }
                }
            }
            try {
                val future = importPool.submit(task)
                self[0] = future
                importFutures[url] = future
                if (future.isDone) importFutures.remove(url, future)
            } catch (e: java.util.concurrent.RejectedExecutionException) {
                val busy = PluginStore.errorJson(
                    "IMPORT_BUSY", "导入任务过多，请稍后重试"
                )
                runOnUiThread {
                    if (!activityDestroyed) webView.evaluateJavascript(
                        "window.__sonicPluginImportScanned && " +
                            "window.__sonicPluginImportScanned($busy)", null
                    )
                }
            }
        }

        @JavascriptInterface
        fun pluginConfirmInstall(pendingId: String): String =
            PluginStore.confirmInstall(this@MainActivity, pendingId).toString()

        @JavascriptInterface
        fun pluginSetEnabled(id: String, enabled: Boolean): String =
            PluginStore.setEnabled(this@MainActivity, id, enabled).toString()

        @JavascriptInterface
        fun pluginRemove(id: String): String =
            PluginStore.remove(this@MainActivity, id).toString()

        /** 逐插件局域网开关（默认关；自建局域网服务类插件才需要，0.13）。 */
        @JavascriptInterface
        fun pluginSetAllowPrivate(id: String, allow: Boolean): String =
            PluginStore.setAllowPrivateNetwork(this@MainActivity, id, allow).toString()

        /* -------- EQ 均衡器（0.18.0，独立桥方法，不走 load、不动音量） -------- */

        private fun eqStateJson(): JSONObject =
            PlaybackService.activeEqController?.stateJson() ?: JSONObject()
                .put("supported", false)
                .put("attached", false)
                .put("enabled", false)
                .put("hasControl", false)
                .put("sessionId", 0)
                .put("preset", "")
                .put("bands", org.json.JSONArray())
                .put("rangeMb", org.json.JSONArray().put(-1500).put(1500))
                .put("presets", org.json.JSONArray())
                .put("customPresets", org.json.JSONArray())
                .put("error", "播放服务未启动")

        /** EQ 原生实际状态 JSON，JS 只展示不自算。 */
        @JavascriptInterface
        fun eqState(): String = eqStateJson().toString()

        @JavascriptInterface
        fun eqSetEnabled(enabled: Boolean): String =
            (PlaybackService.activeEqController?.setEnabled(enabled) ?: eqStateJson()).toString()

        @JavascriptInterface
        fun eqSetBand(index: Int, levelMb: Int): String =
            (PlaybackService.activeEqController?.setBand(index, levelMb) ?: eqStateJson()).toString()

        @JavascriptInterface
        fun eqApplyPreset(name: String): String =
            (PlaybackService.activeEqController?.applyPreset(name) ?: eqStateJson()).toString()

        @JavascriptInterface
        fun eqSavePreset(name: String): String =
            (PlaybackService.activeEqController?.saveCustomPreset(name) ?: eqStateJson()).toString()

        @JavascriptInterface
        fun eqRenamePreset(oldName: String, newName: String): String =
            (PlaybackService.activeEqController?.renameCustomPreset(oldName, newName) ?: eqStateJson()).toString()

        @JavascriptInterface
        fun eqDeletePreset(name: String): String =
            (PlaybackService.activeEqController?.deleteCustomPreset(name) ?: eqStateJson()).toString()

        @JavascriptInterface
        fun eqResetPreset(): String =
            (PlaybackService.activeEqController?.resetCurrentPreset() ?: eqStateJson()).toString()

        @JavascriptInterface
        fun eqResetAll(): String =
            (PlaybackService.activeEqController?.resetAll() ?: eqStateJson()).toString()

        @JavascriptInterface
        fun eqSetEditingProfile(key: String): String =
            (PlaybackService.activeEqController?.setEditingProfile(key) ?: eqStateJson()).toString()

        @JavascriptInterface
        fun eqSetActiveProfile(key: String): String =
            (PlaybackService.activeEqController?.setActiveProfileManual(key) ?: eqStateJson()).toString()

        /* -------- 配置备份恢复（0.22.0） -------- */

        private fun eqControllerForBackup(): EqualizerController =
            PlaybackService.activeEqController ?: EqualizerController(this@MainActivity)

        @JavascriptInterface
        fun backupEqExport(): String = eqControllerForBackup().exportJson().toString()

        @JavascriptInterface
        fun backupEqRestore(json: String, merge: Boolean): String = try {
            eqControllerForBackup().restoreJson(JSONObject(json), merge).toString()
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", "EQ 恢复失败：${e.message}").toString()
        }

        @JavascriptInterface
        fun backupPluginsExport(includeScripts: Boolean): String =
            PluginStore.exportForBackup(this@MainActivity, includeScripts).toString()

        @JavascriptInterface
        fun backupPluginsImport(json: String, overwrite: Boolean): String = try {
            PluginStore.importFromBackup(
                this@MainActivity, org.json.JSONArray(json), overwrite
            ).toString()
        } catch (e: Exception) {
            PluginStore.errorJson("BACKUP_IMPORT_FAILED", "插件恢复失败：${e.message}").toString()
        }

        /** 系统文件选择器导出（CREATE_DOCUMENT），结果经 __sonicBackupResult 回 JS。 */
        @JavascriptInterface
        fun backupExportFile(content: String, fileName: String): Boolean {
            if (content.toByteArray(Charsets.UTF_8).size > BACKUP_MAX_BYTES) return false
            pendingBackupExport = content
            runOnUiThread {
                if (activityDestroyed) return@runOnUiThread
                try {
                    val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "application/json"
                        putExtra(Intent.EXTRA_TITLE, fileName)
                    }
                    @Suppress("DEPRECATION")
                    startActivityForResult(intent, REQ_BACKUP_EXPORT)
                } catch (e: Exception) {
                    pendingBackupExport = null
                    val payload = JSONObject().put("ok", false)
                        .put("message", "无法打开文件选择器：${e.message}")
                    webView.evaluateJavascript(
                        "window.__sonicBackupResult && window.__sonicBackupResult($payload)", null
                    )
                }
            }
            return true
        }

        /** 系统文件选择器导入（OPEN_DOCUMENT），文本经 __sonicBackupImported 回 JS。 */
        @JavascriptInterface
        fun backupImportFile(): Boolean {
            runOnUiThread {
                if (activityDestroyed) return@runOnUiThread
                try {
                    val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).apply {
                        addCategory(Intent.CATEGORY_OPENABLE)
                        type = "*/*"
                        putExtra(
                            Intent.EXTRA_MIME_TYPES,
                            arrayOf("application/json", "text/plain", "application/octet-stream")
                        )
                    }
                    @Suppress("DEPRECATION")
                    startActivityForResult(intent, REQ_BACKUP_IMPORT)
                } catch (e: Exception) {
                    val payload = JSONObject().put("ok", false)
                        .put("message", "无法打开文件选择器：${e.message}")
                    webView.evaluateJavascript(
                        "window.__sonicBackupImported && window.__sonicBackupImported($payload)", null
                    )
                }
            }
            return true
        }

        /* -------- 播放统计（0.23.0） -------- */

        private fun statsStore(): PlayStatsStore = PlayStatsStore(this@MainActivity)

        /** 开始一次逻辑播放：先 flush 旧事件片段，再建新事件并设为当前。 */
        @JavascriptInterface
        fun statsBegin(json: String): String = try {
            PlaybackService.activeService?.flushStatsSegment("begin")
            val id = statsStore().begin(JSONObject(json))
            PlayStatsStore.setCurrentEventId(this@MainActivity, id)
            PlaybackService.activeService?.onStatsEventBegan()
            JSONObject().put("ok", true).put("id", id).toString()
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "statsBegin failed").toString()
        }

        /** 换源沿用同一事件，只更新来源字段（修双计数 P1-6）。 */
        @JavascriptInterface
        fun statsUpdateTrack(json: String): String = try {
            val id = PlayStatsStore.currentEventId(this@MainActivity)
            val ok = statsStore().updateTrack(id, JSONObject(json))
            JSONObject().put("ok", ok).put("id", id).toString()
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "statsUpdate failed").toString()
        }

        @JavascriptInterface
        fun statsQuery(): String = try {
            PlaybackService.activeService?.flushStatsSegment("query")
            PlaybackService.activeService?.onStatsEventBegan()
            statsStore().query().toString()
        } catch (e: Exception) {
            JSONObject().put("supported", false).put("error", e.message ?: "statsQuery failed").toString()
        }

        /** 0.33 听歌报告周期查询：复用 statsQuery 的 flush 路径，不改其返回。 */
        @JavascriptInterface
        fun statsReportQuery(startMs: Long, endMs: Long): String = try {
            PlaybackService.activeService?.flushStatsSegment("report")
            PlaybackService.activeService?.onStatsEventBegan()
            statsStore().queryReport(startMs, endMs).toString()
        } catch (e: Exception) {
            JSONObject().put("supported", false).put("error", e.message ?: "statsReport failed").toString()
        }

        /** 历史单删联动：软删除该曲全部事件，返回 id 列表供撤销。 */
        @JavascriptInterface
        fun statsDeleteTrack(trackKey: String): String = try {
            PlaybackService.activeService?.flushStatsSegment("delete")
            PlaybackService.activeService?.onStatsEventBegan()
            JSONObject().put("ok", true)
                .put("ids", statsStore().softDeleteByKey(trackKey)).toString()
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "statsDelete failed").toString()
        }

        @JavascriptInterface
        fun statsDeleteAll(): String = try {
            PlaybackService.activeService?.flushStatsSegment("deleteAll")
            PlaybackService.activeService?.onStatsEventBegan()
            JSONObject().put("ok", true).put("ids", statsStore().softDeleteAll()).toString()
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "statsDeleteAll failed").toString()
        }

        @JavascriptInterface
        fun statsRestore(idsJson: String): String = try {
            val n = statsStore().restore(org.json.JSONArray(idsJson))
            JSONObject().put("ok", true).put("restored", n).toString()
        } catch (e: Exception) {
            JSONObject().put("ok", false).put("error", e.message ?: "statsRestore failed").toString()
        }

        /** 0.16 音频诊断：输出设备/解码器/音频轨格式。蓝牙协商编码无公开 API，不硬读。 */
        @JavascriptInterface
        fun audioDiagnostics(): String {
            return JSONObject()
                .put("output", currentOutputDevice())
                .put("decoder", PlaybackService.audioDecoderName)
                .put(
                    "format",
                    if (cachedFormatJson.isEmpty()) JSONObject()
                    else JSONObject(cachedFormatJson)
                )
                .put("eq", eqStateJson())
                .put("hasItem", cachedHasItem)
                .put("playing", cachedPlaying)
                .toString()
        }

        /** 0.25 应用内检查更新 */
        @JavascriptInterface
        fun updateCheck(manual: Boolean) { UpdateManager.check(this@MainActivity, manual) }

        @JavascriptInterface
        fun updateDownload() { UpdateManager.download(this@MainActivity) }

        @JavascriptInterface
        fun updateInstall(): String = UpdateManager.install(this@MainActivity)

        @JavascriptInterface
        fun updateSkip(version: String) { UpdateManager.skip(this@MainActivity, version) }

        @JavascriptInterface
        fun updateState(): String = UpdateManager.stateJson().toString()

        @JavascriptInterface
        fun updateOpenRelease() { runOnUiThread { UpdateManager.openRelease(this@MainActivity) } }

        @JavascriptInterface
        fun crashLogState(): String = JSONObject()
            .put("enabled", CrashLog.isEnabled(this@MainActivity))
            .put("bytes", CrashLog.text(this@MainActivity).length).toString()

        @JavascriptInterface
        fun crashLogSetEnabled(enabled: Boolean) {
            CrashLog.setEnabled(this@MainActivity, enabled)
        }

        @JavascriptInterface
        fun crashLogText(): String = CrashLog.text(this@MainActivity)

        @JavascriptInterface
        fun crashLogClear() { CrashLog.clear(this@MainActivity) }

        /** 同步查询当前原生播放状态（页面重载后恢复 UI 用，0.15 含曲目/进度/序号）。 */
        @JavascriptInterface
        fun getState(): String {
            return JSONObject()
                .put("ready", cachedReady)
                .put("hasItem", cachedHasItem)
                .put("playing", cachedPlaying)
                .put("seq", currentLoadSeq)
                .put("mediaId", cachedMediaId)
                .put("position", cachedPositionMs / 1000.0)
                .put("duration", cachedDurationMs / 1000.0)
                .put("speed", cachedSpeed.toDouble())
                .put("speedSupported", cachedSpeedSupported ?: false)
                .put(
                    "sleep",
                    PlaybackService.activeService?.sleepStateJson()
                        ?: JSONObject().put("supported", false).put("mode", "off")
                )
                .toString()
        }
    }

    companion object {
        private const val TAG = "Sonic"
        private const val REQ_FILE_CHOOSER = 1001
        private const val REQ_QQ_LOGIN = 1002
        private const val REQ_NETEASE_LOGIN = 1003
        private const val REQ_BODIAN_LOGIN = 1004
        private const val REQ_LOCAL_MEDIA = 1004
        private const val REQ_BACKUP_EXPORT = 1005
        private const val REQ_BACKUP_IMPORT = 1006
        private const val BACKUP_MAX_BYTES = 10 * 1024 * 1024
        @Volatile private var splashShownInProcess = false
        private const val SPLASH_MIN_MS = 600L
        private const val SPLASH_TIMEOUT_MS = 4000L
        private val LIGHT_BG = android.graphics.Color.rgb(246, 246, 244)
        private val DARK_BG = android.graphics.Color.rgb(11, 13, 14)
    }
}
