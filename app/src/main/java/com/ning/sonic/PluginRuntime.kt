package com.ning.sonic

import android.annotation.SuppressLint
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.Base64
import android.util.Log
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import okhttp3.Call
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.ArrayBlockingQueue
import java.util.concurrent.Future
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.Semaphore
import java.util.concurrent.ThreadPoolExecutor
import java.util.concurrent.TimeUnit
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/**
 * 插件沙箱运行时（MusicFree + LX 协议兼容层）：隔离 WebView 方案。
 * LX 只做播放器侧协议兼容，不预置任何 LX 音源脚本。
 *
 * 选型理由（对比 QuickJS）：
 * - quickjs-kt 仍是 alpha、需新增协程依赖与原生 .so，且无 DOM，
 *   cheerio/dayjs/crypto-js 都要打包 JS 库进包，体积与维护成本高。
 * - 隔离 WebView 复用系统 Chromium（V8 + DOMParser）：cheerio 子集用原生 DOM 实现，
 *   Promise/异步天然支持，零新依赖；渲染进程与主 UI 隔离。
 *
 * 隔离措施：
 * - 独立 WebView 实例，不挂 SonicNative 桥；只挂窄桥 PluginHost（http/log/crypto/result）。
 * - domStorage/数据库/文件访问全关；shouldInterceptRequest 拦截一切网络，
 *   只放行沙箱页自身 assets，其余返回 403——插件联网只能走原生转发。
 * - prelude 删除 fetch/XHR/WebSocket 等直连通道，axios 垫片经原生层发请求：
 *   PluginNetGuard 逐跳强制域名白名单/内网阻断/禁止降级/凭证外发拦截（0.13），
 *   域名逐条记日志、响应大小与超时有上限、敏感请求头过滤。
 * - 插件拿不到登录凭证、localStorage、文件与主 UI 的任何对象；
 *   密码类 userVariables 不注入沙箱（0.13），需要密码的插件明确不支持。
 * - 单插件单实例、调用串行、超时销毁实例（防死循环拖住）。
 * - 全局并发上限 4（0.15）：超限排队等待，20s 仍无空位明确报错，
 *   防止聚合搜索/换源/歌词并发把沙箱与转发线程池打满。
 * - HTTP 子请求资源隔离（0.16.1，GPT 补漏 P1）：有界线程池（8 线程/队列 64，
 *   拒绝即 PLUGIN_BUSY）+ 全局 HTTP 并发 8 + 单插件 HTTP 并发 4（排队 10s
 *   超时 PLUGIN_BUSY）+ 请求 JSON/Body/请求头数量与总长上限；销毁实例时
 *   pending 调用立即失败、关联 HTTP 任务取消/断连，旧实例结果不回传。
 */
object PluginRuntime {

    private const val TAG = "SonicPlugin"
    private const val CALL_TIMEOUT_MS = 25_000L
    private const val MAX_RESPONSE_BYTES = 2 * 1024 * 1024
    private const val MAX_CONCURRENT_CALLS = 4
    private const val CALL_QUEUE_TIMEOUT_MS = 20_000L
    private val callSemaphore = Semaphore(MAX_CONCURRENT_CALLS, true)
    private const val SANDBOX_ORIGIN = "https://appassets.androidplatform.net"

    // 0.16.1 HTTP 子请求资源上限（与方法调用上限 4 协调：聚合搜索 3 插件
    // 各发 1-2 个请求不误伤，单插件刷请求被单插件上限挡住）
    private const val MAX_HTTP_GLOBAL = 8
    private const val MAX_HTTP_PER_PLUGIN = 4
    private const val HTTP_QUEUE_TIMEOUT_MS = 10_000L
    private const val MAX_REQ_JSON_CHARS = 1024 * 1024
    private const val MAX_BODY_BYTES = 512 * 1024
    private const val MAX_HEADER_COUNT = 32
    private const val MAX_HEADER_TOTAL_CHARS = 16 * 1024
    private val httpSemaphore = Semaphore(MAX_HTTP_GLOBAL, true)

    private val runtimes = ConcurrentHashMap<String, Runtime>()

    // 0.17.1：驻留沙箱 WebView 总量上限 + 空闲淘汰。调用/HTTP 并发上限
    // 只管在途任务，管不了依次用过的插件 WebView 长期驻留；超限时淘汰
    // 最久未用且无在途调用/HTTP 的实例，下次使用重新创建。
    private const val MAX_RUNTIMES = 4
    private val runtimesLock = Any()

    private fun evictIdleRuntimesLocked(keepId: String) {
        while (runtimes.size > MAX_RUNTIMES) {
            val victim = runtimes.entries
                .filter { it.key != keepId && it.value.isIdle() }
                .minByOrNull { it.value.lastUsedMs } ?: break
            runtimes.remove(victim.key, victim.value)
            victim.value.destroy()
            Log.i(TAG, "plugin runtime evicted (idle): ${victim.key}")
        }
    }
    private val mainHandler = Handler(Looper.getMainLooper())
    private val httpPool = ThreadPoolExecutor(
        MAX_HTTP_GLOBAL, MAX_HTTP_GLOBAL, 60L, TimeUnit.SECONDS,
        ArrayBlockingQueue(64),
        { r -> Thread(r, "sonic-plugin-http").apply { isDaemon = true } },
        ThreadPoolExecutor.AbortPolicy()
    )

    fun shutdown(id: String) {
        synchronized(runtimesLock) { runtimes.remove(id) }?.destroy()
    }

    /** 0.38 T2：写 meta 与 shutdown 与 call() 的 enabled 检查同锁。 */
    fun shutdownWith(id: String, writeMeta: () -> Unit) {
        val rt = synchronized(runtimesLock) { writeMeta(); runtimes.remove(id) }
        rt?.destroy()
    }

    fun shutdownAll() {
        runtimes.values.forEach { it.destroy() }
        runtimes.clear()
    }

    /**
     * 调用插件方法。argsJson 为 JSON 数组字符串，返回插件返回值的 JSON 字符串。
     * 失败抛 PluginException（code/message 供 UI 展示）。必须在后台线程调用。
     */
    fun call(context: Context, pluginId: String, method: String, argsJson: String): String {
        // 0.38 T2：enabled 检查与 computeIfAbsent 同锁，stale 重试每轮复查
        repeat(2) { attempt ->
            val runtime = synchronized(runtimesLock) {
                val meta = PluginStore.meta(context, pluginId)
                    ?: throw PluginException("PLUGIN_NOT_FOUND", "插件不存在")
                if (!meta.optBoolean("enabled")) {
                    throw PluginException("PLUGIN_DISABLED", "插件「${meta.optString("platform")}」已禁用")
                }
                val rt = runtimes.computeIfAbsent(pluginId) {
                    Runtime(context.applicationContext, pluginId)
                }
                rt.touch()
                evictIdleRuntimesLocked(pluginId)
                rt
            }
            try {
                return runtime.call(method, argsJson)
            } catch (e: PluginException) {
                if (e.code != "PLUGIN_STALE") throw e
                runtimes.remove(pluginId, runtime)
                if (attempt == 1) {
                    throw PluginException("PLUGIN_LOAD_FAILED", "插件沙箱初始化失败，请重试")
                }
            }
        }
        throw PluginException("PLUGIN_LOAD_FAILED", "插件沙箱初始化失败，请重试")
    }

    class PluginException(val code: String, message: String) : Exception(message)

    private class Runtime(
        private val context: Context,
        private val pluginId: String
    ) {
        private var webView: WebView? = null
        @Volatile private var loaded = false
        @Volatile private var loadError: String? = null
        private val loadLatch = CountDownLatch(1)
        private val pendingCalls = ConcurrentHashMap<String, PendingCall>()
        private val callLock = Any()
        @Volatile private var destroyed = false
        @Volatile var lastUsedMs: Long = System.currentTimeMillis()
            private set

        fun touch() { lastUsedMs = System.currentTimeMillis() }

        /** 无在途方法调用、无在途 HTTP 子请求才可空闲淘汰。 */
        fun isIdle(): Boolean =
            !destroyed && pendingCalls.isEmpty() && httpFutures.isEmpty() &&
                activeCalls.isEmpty()

        private val httpPermits = Semaphore(MAX_HTTP_PER_PLUGIN, true)
        private val httpFutures = ConcurrentHashMap.newKeySet<Future<*>>()
        private val activeCalls = ConcurrentHashMap.newKeySet<Call>()

        private class PendingCall {
            val latch = CountDownLatch(1)
            @Volatile var resultJson: String? = null
            @Volatile var error: String? = null
        }

        init {
            mainHandler.post { createWebView() }
        }

        @SuppressLint("SetJavaScriptEnabled")
        private fun createWebView() {
            try {
                val wv = WebView(context)
                webView = wv
                wv.settings.apply {
                    javaScriptEnabled = true
                    domStorageEnabled = false
                    databaseEnabled = false
                    allowFileAccess = false
                    allowContentAccess = false
                    mediaPlaybackRequiresUserGesture = true
                    cacheMode = WebSettings.LOAD_NO_CACHE
                    // 沙箱页是 https 伪源；混合内容一律禁止，插件 http 请求走原生层
                    mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                }
                wv.webViewClient = object : WebViewClient() {
                    override fun shouldInterceptRequest(
                        view: WebView,
                        request: WebResourceRequest
                    ): WebResourceResponse? {
                        val url = request.url
                        val path = url.path ?: ""
                        if (url.host == "appassets.androidplatform.net" &&
                            path.startsWith("/plugin-sandbox/")
                        ) {
                            val assetPath = path.removePrefix("/")
                            return try {
                                val stream = context.assets.open(assetPath)
                                val mime = when {
                                    assetPath.endsWith(".html") -> "text/html"
                                    assetPath.endsWith(".js") -> "application/javascript"
                                    else -> "text/plain"
                                }
                                WebResourceResponse(mime, "utf-8", stream)
                            } catch (e: Exception) {
                                WebResourceResponse(
                                    "text/plain", "utf-8", 404, "Not Found",
                                    emptyMap(), ByteArrayInputStream(ByteArray(0))
                                )
                            }
                        }
                        // 其余一切网络请求拦截：插件只能经 PluginHost 原生转发联网
                        Log.w(TAG, "sandbox blocked direct request: ${url.host} plugin=$pluginId")
                        return WebResourceResponse(
                            "text/plain", "utf-8", 403, "Blocked",
                            emptyMap(), ByteArrayInputStream(ByteArray(0))
                        )
                    }

                    override fun onPageFinished(view: WebView, url: String) {
                        injectPlugin()
                    }
                }
                wv.addJavascriptInterface(HostBridge(), "PluginHost")
                wv.loadUrl("$SANDBOX_ORIGIN/plugin-sandbox/sandbox.html")
            } catch (e: Exception) {
                loadError = "沙箱创建失败：${e.message}"
                loadLatch.countDown()
            }
        }

        private fun injectPlugin() {
            val code = PluginStore.code(context, pluginId)
            if (code == null) {
                loadError = "插件文件缺失或哈希校验失败，已拒绝运行"
                loadLatch.countDown()
                return
            }
            val meta = PluginStore.meta(context, pluginId)
            val protocol = meta?.optString("protocol", "musicfree") ?: "musicfree"
            val info = JSONObject()
                .put("name", meta?.optString("platform") ?: "")
                .put("description", meta?.optString("description") ?: "")
                .put("version", meta?.optString("version") ?: "")
                .put("author", meta?.optString("author") ?: "")
                .put("homepage", meta?.optString("homepage") ?: "")
            val userVars = PluginStore.publicUserVariables(context, pluginId).toString()
            // 加载结果经 HostBridge.result 回传（LX 允许异步 inited，最长等 20s）
            val loadCallId = "load-" + UUID.randomUUID().toString()
            val pending = PendingCall()
            pendingCalls[loadCallId] = pending
            val script = "window.__sonicPluginLoad(" +
                "${JSONObject.quote(code)}, ${JSONObject.quote(userVars)}, " +
                "${JSONObject.quote(protocol)}, ${JSONObject.quote(info.toString())}, " +
                "${JSONObject.quote(loadCallId)})"
            webView?.evaluateJavascript(script, null)
            Thread {
                val finished = pending.latch.await(20, TimeUnit.SECONDS)
                if (!finished) {
                    pendingCalls.remove(loadCallId)
                    loadError = "插件加载超时（20s）"
                } else if (pending.error != null) {
                    // prelude 失败时 error 载荷是 {ok:false,error} JSON
                    loadError = try {
                        "插件加载失败：" + JSONObject(pending.error).optString("error", pending.error)
                    } catch (e: Exception) {
                        "插件加载失败：${pending.error}"
                    }
                } else {
                    try {
                        val parsed = JSONObject(pending.resultJson ?: "{}")
                        if (parsed.optBoolean("ok")) {
                            loaded = true
                            Log.i(TAG, "plugin loaded: $pluginId protocol=$protocol " +
                                "caps=${parsed.optJSONArray("capabilities")}")
                        } else {
                            loadError = "插件加载失败：${parsed.optString("error")}"
                        }
                    } catch (e: Exception) {
                        loadError = "插件加载结果解析失败"
                    }
                }
                loadLatch.countDown()
            }.start()
        }

        fun call(method: String, argsJson: String): String {
            synchronized(callLock) {
                // 全局并发上限：在单插件串行锁内取许可，同一插件的排队调用
                // 不占用全局名额；超限排队 20s 后明确报错（不无限堆积线程）。
                if (!callSemaphore.tryAcquire(CALL_QUEUE_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                    throw PluginException(
                        "PLUGIN_BUSY",
                        "插件调用繁忙（并发上限 $MAX_CONCURRENT_CALLS），请稍后重试"
                    )
                }
                try {
                    return callLocked(method, argsJson)
                } finally {
                    touch()
                    callSemaphore.release()
                }
            }
        }

        private fun callLocked(method: String, argsJson: String): String {
                if (!loadLatch.await(CALL_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                    destroy()
                    runtimes.remove(pluginId)
                    throw PluginException("PLUGIN_TIMEOUT", "插件加载超时，已重置沙箱")
                }
                loadError?.let { throw PluginException("PLUGIN_LOAD_FAILED", it) }
                if (!loaded) throw PluginException("PLUGIN_STALE", "插件沙箱已重置")

                val callId = UUID.randomUUID().toString()
                val pending = PendingCall()
                pendingCalls[callId] = pending
                val script = "window.__sonicPluginCall(" +
                    "${JSONObject.quote(callId)}, ${JSONObject.quote(method)}, " +
                    "${JSONObject.quote(argsJson)})"
                mainHandler.post { webView?.evaluateJavascript(script, null) }

                if (!pending.latch.await(CALL_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                    pendingCalls.remove(callId)
                    // 超时销毁实例：防死循环/挂起的插件拖住后续调用
                    destroy()
                    runtimes.remove(pluginId)
                    throw PluginException("PLUGIN_TIMEOUT", "插件调用超时（${CALL_TIMEOUT_MS / 1000}s），已重置沙箱")
                }
                pending.error?.let {
                    throw PluginException("PLUGIN_ERROR", it.take(300))
                }
                return pending.resultJson ?: "null"
        }

        fun destroy() {
            if (destroyed) return
            destroyed = true
            loaded = false
            // 等待中的调用立即失败，不等 25s 超时；旧实例结果不再回传新实例
            pendingCalls.values.forEach {
                it.error = "插件沙箱已重置"
                it.latch.countDown()
            }
            pendingCalls.clear()
            // 取消关联 HTTP 任务并断开进行中的连接
            httpFutures.forEach { it.cancel(true) }
            httpFutures.clear()
            activeCalls.forEach { try { it.cancel() } catch (_: Exception) {} }
            activeCalls.clear()
            mainHandler.post {
                webView?.apply {
                    stopLoading()
                    removeJavascriptInterface("PluginHost")
                    destroy()
                }
                webView = null
            }
        }

        /** 沙箱窄桥：插件唯一能触达的原生能力。 */
        inner class HostBridge {

            /** 方法调用结果回传（prelude 调用）。 */
            @JavascriptInterface
            fun result(callId: String, ok: Boolean, payload: String) {
                if (destroyed) return
                val pending = pendingCalls.remove(callId) ?: return
                if (ok) pending.resultJson = payload else pending.error = payload
                pending.latch.countDown()
            }

            @JavascriptInterface
            fun log(level: String, message: String) {
                // 截断并脱敏：插件日志里若混入 password/token 字段值，打码后再记
                val safe = message.take(500)
                    .replace(Regex("""(?i)(password|token|cookie|secret)["']?\s*[:=]\s*["']?[^"',\s}]+"""), "$1=***")
                Log.d(TAG, "[$pluginId] $level: $safe")
            }

            /** 同步加密原语，供 crypto-js 垫片用。op: md5/sha1/sha256/hmac-sha1/hmac-sha256 */
            @JavascriptInterface
            fun crypto(op: String, key: String, message: String): String {
                return try {
                    val bytes = when (op) {
                        "md5" -> MessageDigest.getInstance("MD5")
                            .digest(message.toByteArray(Charsets.UTF_8))
                        "sha1" -> MessageDigest.getInstance("SHA-1")
                            .digest(message.toByteArray(Charsets.UTF_8))
                        "sha256" -> MessageDigest.getInstance("SHA-256")
                            .digest(message.toByteArray(Charsets.UTF_8))
                        "hmac-sha1", "hmac-sha256" -> {
                            val algo = if (op == "hmac-sha1") "HmacSHA1" else "HmacSHA256"
                            val mac = Mac.getInstance(algo)
                            mac.init(SecretKeySpec(key.toByteArray(Charsets.UTF_8), algo))
                            mac.doFinal(message.toByteArray(Charsets.UTF_8))
                        }
                        else -> return ""
                    }
                    bytes.joinToString("") { "%02x".format(it) }
                } catch (e: Exception) {
                    ""
                }
            }

            /**
             * 原生转发 HTTP。reqJson: {method,url,headers:{},body,timeoutMs}
             * 结果经 window.__sonicHttpResult(id, json) 回沙箱。
             */
            @JavascriptInterface
            fun httpRequest(requestId: String, reqJson: String) {
                if (destroyed) return
                val self = arrayOfNulls<Future<*>>(1)
                val task = Runnable {
                    try { runHttpTask(requestId, reqJson) }
                    finally { self[0]?.let { httpFutures.remove(it) } }
                }
                try {
                    val future = httpPool.submit(task)
                    self[0] = future
                    httpFutures.add(future)
                    if (future.isDone) httpFutures.remove(future)
                } catch (e: RejectedExecutionException) {
                    val response = JSONObject().put("ok", false)
                        .put("error", "PLUGIN_BUSY: 插件 HTTP 队列已满，请稍后重试")
                    val script = "window.__sonicHttpResult(" +
                        "${JSONObject.quote(requestId)}, " +
                        "${JSONObject.quote(response.toString())})"
                    mainHandler.post {
                        if (!destroyed) webView?.evaluateJavascript(script, null)
                    }
                }
            }

            private fun runHttpTask(requestId: String, reqJson: String) {
                run {
                    val response = try {
                        if (reqJson.length > MAX_REQ_JSON_CHARS) {
                            throw IllegalArgumentException(
                                "PLUGIN_BUSY: 请求过大（>${MAX_REQ_JSON_CHARS / 1024}KB），已拒绝"
                            )
                        }
                        // 单插件 + 全局 HTTP 并发上限，排队超时明确 PLUGIN_BUSY
                        val deadline = System.currentTimeMillis() + HTTP_QUEUE_TIMEOUT_MS
                        if (!httpPermits.tryAcquire(HTTP_QUEUE_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                            throw IllegalStateException(
                                "PLUGIN_BUSY: 插件 HTTP 并发上限 $MAX_HTTP_PER_PLUGIN，排队超时"
                            )
                        }
                        try {
                            val remain = (deadline - System.currentTimeMillis()).coerceAtLeast(0)
                            if (!httpSemaphore.tryAcquire(remain, TimeUnit.MILLISECONDS)) {
                                throw IllegalStateException(
                                    "PLUGIN_BUSY: 全局 HTTP 并发上限 $MAX_HTTP_GLOBAL，排队超时"
                                )
                            }
                            try {
                                if (destroyed) throw IllegalStateException("插件沙箱已重置")
                                doHttp(JSONObject(reqJson))
                            } finally {
                                httpSemaphore.release()
                            }
                        } finally {
                            httpPermits.release()
                        }
                    } catch (e: Exception) {
                        JSONObject()
                            .put("ok", false)
                            .put("error", networkErrorMessage(reqJson, e))
                    }
                    if (destroyed) return
                    val script = "window.__sonicHttpResult(" +
                        "${JSONObject.quote(requestId)}, " +
                        "${JSONObject.quote(response.toString())})"
                    mainHandler.post {
                        if (!destroyed) webView?.evaluateJavascript(script, null)
                    }
                }
            }
        }

        /** 把底层网络异常翻译成可区分的提示：网络不通 ≠ 插件未就绪。 */
        private fun networkErrorMessage(reqJson: String, e: Exception): String {
            // 资源上限类错误原样回传，不翻译成网络问题
            e.message?.takeIf {
                it.startsWith("PLUGIN_BUSY") || it.contains("被拦截")
            }?.let { return it }
            val host = try {
                URL(JSONObject(reqJson).optString("url")).host
            } catch (_: Exception) { "" }
            val where = if (host.isNotEmpty()) " $host" else ""
            return when (e) {
                is java.net.UnknownHostException ->
                    "网络不通：无法解析$where（检查网络/VPN 路由）"
                is java.net.ConnectException ->
                    "网络不通：无法连接$where（检查网络/VPN 路由）"
                is java.net.SocketTimeoutException, is java.io.InterruptedIOException ->
                    "网络超时：连接$where 超时（检查网络/VPN 路由）"
                is javax.net.ssl.SSLException ->
                    "网络不通：与$where 的 TLS 连接失败"
                else -> (e.message ?: "网络请求失败").take(300)
            }
        }

        private fun doHttp(req: JSONObject): JSONObject {
            val method = req.optString("method", "GET").uppercase()
            var url = URL(req.optString("url"))
            require(url.protocol == "http" || url.protocol == "https") {
                "只允许 http/https 请求"
            }
            val timeoutMs = req.optInt("timeoutMs", 15_000).coerceIn(1_000, 30_000)
            val headers = req.optJSONObject("headers") ?: JSONObject()
            val body = if (req.has("body") && !req.isNull("body")) req.optString("body") else null
            // 0.16.1 请求资源上限：Body/请求头数量与总长
            require(body == null ||
                body.toByteArray(Charsets.UTF_8).size <= MAX_BODY_BYTES) {
                "PLUGIN_BUSY: 请求 Body 超过 ${MAX_BODY_BYTES / 1024}KB 上限，已拒绝"
            }
            var headerCount = 0
            var headerChars = 0
            for (name in headers.keys()) {
                headerCount++
                headerChars += name.length + headers.optString(name).length
            }
            require(headerCount <= MAX_HEADER_COUNT &&
                headerChars <= MAX_HEADER_TOTAL_CHARS) {
                "PLUGIN_BUSY: 请求头过多或过长，已拒绝"
            }

            val allowlist = PluginStore.allowedDomains(context, pluginId)
            val allowPrivate = PluginStore.allowPrivateNetwork(context, pluginId)
            val secrets = PluginStore.secretValues(context, pluginId)
            val headerValues = headers.keys().asSequence()
                .map { headers.optString(it) }.toList()

            var redirects = 0
            while (true) {
                // 每一跳（含重定向目标）都过守卫：白名单/内网/凭证外发
                try {
                    PluginNetGuard.checkHop(
                        url, allowlist, allowPrivate, secrets, body, headerValues
                    )
                } catch (e: PluginNetGuard.BlockedException) {
                    PluginStore.logNetwork(context, pluginId, "BLOCKED ${url.host}")
                    PluginStore.noteBlockedDomain(context, pluginId, url.host)
                    Log.w(TAG, "plugin net blocked: $pluginId ${url.host}")
                    throw e
                }
                PluginStore.logNetwork(context, pluginId, url.host)
                // 0.42 OkHttp + GuardedDns：解析与连接同一批已检查 IP，根治 TOCTOU
                val client = PinnedHttp.client(
                    { allowPrivate }, minOf(timeoutMs, 10_000).toLong(), timeoutMs.toLong())
                val reqBuilder = Request.Builder().url(url)
                    .header("User-Agent",
                        "Mozilla/5.0 (Linux; Android) Aoi/${BuildConfig.VERSION_NAME}")
                    .header("Accept-Encoding", "identity")
                // 请求头过滤：Host/Content-Length 等由连接层管理；Authorization 不转发
                for (name in headers.keys()) {
                    val lower = name.lowercase()
                    if (lower in setOf("host", "content-length", "connection",
                            "authorization", "accept-encoding")) continue
                    reqBuilder.header(name, headers.optString(name))
                }
                val reqBody = if (body != null && method in setOf("POST", "PUT", "PATCH")) {
                    val ct = headers.keys().asSequence()
                        .firstOrNull { it.equals("content-type", true) }
                        ?.let { headers.optString(it) }
                    body.toByteArray(Charsets.UTF_8)
                        .toRequestBody(ct?.toMediaTypeOrNull())
                } else null
                reqBuilder.method(method, reqBody)
                val call = client.newCall(reqBuilder.build())
                activeCalls.add(call)
                try {
                    val resp = call.execute()
                    resp.use {
                        val status = resp.code
                        if (status in 301..308 && status != 304) {
                            val location = resp.header("Location")
                            if (location == null) throw PluginNetGuard.BlockedException(
                                "插件网络失败：重定向缺少 Location（HTTP $status）")
                            if (redirects >= 5) throw PluginNetGuard.BlockedException(
                                "插件网络失败：重定向次数超过 5 次上限")
                            val next = URL(url, location)
                            if (PluginNetGuard.isDowngrade(url, next)) {
                                PluginStore.logNetwork(
                                    context, pluginId, "BLOCKED-DOWNGRADE ${next.host}")
                                PluginStore.noteBlockedDomain(context, pluginId, next.host)
                                throw PluginNetGuard.BlockedException(
                                    "插件网络被拦截：重定向从 https 降级到 http（${next.host}）")
                            }
                            redirects++
                            url = next
                            return@use Unit
                        }
                        var stream = resp.body?.byteStream()
                        if (stream != null &&
                            (resp.header("Content-Encoding") ?: "").contains("gzip", true)) {
                            stream = java.util.zip.GZIPInputStream(stream)
                        }
                        val bytes = stream?.use { input ->
                            val buf = ByteArray(MAX_RESPONSE_BYTES + 1)
                            var total = 0
                            while (true) {
                                val n = input.read(buf, total, buf.size - total)
                                if (n < 0) break
                                total += n
                                require(total <= MAX_RESPONSE_BYTES) { "响应超过 2MB 上限" }
                            }
                            buf.copyOf(total)
                        } ?: ByteArray(0)
                        val respHeaders = JSONObject()
                        for (name in resp.headers.names()) {
                            respHeaders.put(name.lowercase(),
                                resp.headers.values(name).joinToString(", "))
                        }
                        Log.i(TAG, "http $pluginId ${url.host} status=$status bytes=${bytes.size}")
                        val contentType = resp.header("Content-Type") ?: ""
                        val isText = contentType.startsWith("text/") ||
                            contentType.contains("json") || contentType.contains("xml") ||
                            contentType.contains("javascript") || contentType.isEmpty()
                        return JSONObject()
                            .put("ok", true)
                            .put("status", status)
                            .put("headers", respHeaders)
                            .put("body",
                                if (isText) String(bytes, Charsets.UTF_8)
                                else Base64.encodeToString(bytes, Base64.NO_WRAP))
                            .put("bodyBase64", !isText)
                    }
                    // 重定向分支落到这里继续下一跳（守卫在循环头逐跳执行）
                    continue
                } catch (e: PluginNetGuard.BlockedException) {
                    // GuardedDns 连接时拦截也记 BLOCKED（checkHop 已记的重复记无害）
                    if (e.message?.contains("被拦截") == true) {
                        PluginStore.logNetwork(context, pluginId, "BLOCKED ${url.host}")
                        PluginStore.noteBlockedDomain(context, pluginId, url.host)
                    }
                    throw e
                } catch (e: java.net.UnknownHostException) {
                    if (e.message?.contains("被拦截") == true) {
                        PluginStore.logNetwork(context, pluginId, "BLOCKED ${url.host}")
                        PluginStore.noteBlockedDomain(context, pluginId, url.host)
                    }
                    throw e
                } finally {
                    activeCalls.remove(call)
                }
            }
        }
    }

    /* ---------------- 接口层：供 MainActivity 拦截插件接口 ---------------- */

    /** 处理 /api/plugins/list 与 /api/plugin/{id}/{search|media|lyric|lx}，返回 JSON 字符串。 */
    fun handleApi(context: Context, uri: android.net.Uri): String {
        val path = uri.path ?: ""
        return try {
            when {
                path == "/api/plugins/list" -> JSONObject()
                    .put("ok", true)
                    .put("plugins", PluginStore.list(context))
                    .toString()
                path.startsWith("/api/plugin/") -> {
                    val parts = path.removePrefix("/api/plugin/").split("/")
                    require(parts.size == 2) { "接口路径不合法" }
                    val (pluginId, action) = parts
                    val result = when (action) {
                        "search" -> call(
                            context, pluginId, "search",
                            JSONArray()
                                .put(uri.getQueryParameter("q") ?: "")
                                .put(uri.getQueryParameter("page")?.toIntOrNull() ?: 1)
                                .put(uri.getQueryParameter("type") ?: "music")
                                .toString()
                        )
                        "media" -> call(
                            context, pluginId, "getMediaSource",
                            JSONArray()
                                .put(JSONObject(uri.getQueryParameter("item") ?: "{}"))
                                .put(uri.getQueryParameter("quality") ?: "standard")
                                .toString()
                        )
                        "lyric" -> call(
                            context, pluginId, "getLyric",
                            JSONArray()
                                .put(JSONObject(uri.getQueryParameter("item") ?: "{}"))
                                .toString()
                        )
                        "lx" -> call(
                            context, pluginId, "lxRequest",
                            JSONArray()
                                .put(JSONObject(uri.getQueryParameter("payload") ?: "{}"))
                                .toString()
                        )
                        else -> throw PluginException("BAD_ACTION", "未知插件接口：$action")
                    }
                    JSONObject().put("ok", true)
                        .put("data", org.json.JSONTokener(result).nextValue())
                        .toString()
                }
                else -> PluginStore.errorJson("NOT_FOUND", "未知接口").toString()
            }
        } catch (e: PluginException) {
            PluginStore.errorJson(e.code, e.message ?: "插件调用失败").toString()
        } catch (e: Exception) {
            PluginStore.errorJson("PLUGIN_ERROR", (e.message ?: "插件调用失败").take(300)).toString()
        }
    }
}
