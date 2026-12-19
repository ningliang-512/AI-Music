package com.ning.sonic

import android.annotation.SuppressLint
import android.app.Activity
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.util.Log
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast

/**
 * QQ 音乐应用内登录（0.3.0 修复白屏）。
 *
 * 上一版直接加载 wk_v17/common_login.html + 桌面 UA，真机整页空白：
 * 该页是给首页弹窗用的 iframe 组件，独立打开不渲染。
 * 现改为桌面 UA 打开 y.qq.com 首页（右上角有「登录」；移动 UA 会被分流到
 * 没有登录入口的移动 H5），并接管 window.open 弹窗（QQ 互联登录是弹窗，
 * WebView 默认丢弃会导致点登录没反应）。多入口兜底 + 加载/错误可见提示。
 *
 * 登录后从 CookieManager 捕获 uin + qm_keyst/qqmusic_key，
 * 经 CredentialStore 加密保存。凭证不进 JS、不写日志（状态栏只显示域名+路径）。
 */
class QqLoginActivity : Activity() {

    private lateinit var webView: WebView
    private lateinit var statusView: TextView
    private lateinit var progressBar: ProgressBar
    private val handler = Handler(Looper.getMainLooper())
    private var done = false
    private var entryIndex = 0
    private var navigatedBackForTicket = false
    private var blankCheckToken = 0

    private data class Entry(val label: String, val url: String)

    private val entries = listOf(
        Entry("QQ音乐首页（桌面版）", "https://y.qq.com/"),
        Entry("我的音乐", "https://y.qq.com/n/ryqq/profile"),
        Entry("移动版", "https://i.y.qq.com/"),
        Entry("登录组件页", "https://y.qq.com/wk_v17/common_login.html")
    )

    private val cookieDomains = listOf(
        "https://y.qq.com",
        "https://u.y.qq.com",
        "https://c.y.qq.com",
        "https://i.y.qq.com",
        "https://graph.qq.com",
        "https://qq.com"
    )

    private val poller = object : Runnable {
        override fun run() {
            if (done) return
            if (tryCapture()) return
            handler.postDelayed(this, 1000)
        }
    }

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        // 状态栏 inset：顶部栏不再与系统状态栏重叠
        root.setOnApplyWindowInsetsListener { view, insets ->
            val top = if (Build.VERSION.SDK_INT >= 30) {
                insets.getInsets(WindowInsets.Type.statusBars()).top
            } else {
                @Suppress("DEPRECATION") insets.systemWindowInsetTop
            }
            view.setPadding(0, top, 0, 0)
            insets
        }

        // 顶栏压缩（0.7）：单行状态 + 小按钮，不再占半屏
        val dp = resources.displayMetrics.density
        fun compactBtn(label: String): Button = Button(this).apply {
            text = label
            textSize = 12f
            minWidth = 0
            minimumWidth = 0
            minHeight = 0
            minimumHeight = 0
            setPadding((10 * dp).toInt(), (5 * dp).toInt(), (10 * dp).toInt(), (5 * dp).toInt())
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { marginStart = (6 * dp).toInt() }
        }
        val bar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding((12 * dp).toInt(), (6 * dp).toInt(), (12 * dp).toInt(), (6 * dp).toInt())
        }
        val cancel = compactBtn("取消").apply {
            setOnClickListener { finish() }
        }
        statusView = TextView(this).apply {
            text = "正在打开登录页…"
            textSize = 12f
            maxLines = 1
            ellipsize = android.text.TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            setPadding((10 * dp).toInt(), 0, (4 * dp).toInt(), 0)
        }
        val switchBtn = compactBtn("换入口").apply {
            setOnClickListener { switchEntry(auto = false) }
        }
        val finishBtn = compactBtn("完成").apply {
            setOnClickListener {
                if (!tryCapture()) {
                    Toast.makeText(
                        this@QqLoginActivity,
                        "还没检测到登录状态，请先在页面里登录",
                        Toast.LENGTH_SHORT
                    ).show()
                }
            }
        }
        bar.addView(cancel)
        bar.addView(statusView)
        bar.addView(switchBtn)
        bar.addView(finishBtn)
        root.addView(bar)

        progressBar = ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT
            )
            max = 100
        }
        root.addView(progressBar)

        webView = WebView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f
            )
            settings.apply {
                javaScriptEnabled = true
                domStorageEnabled = true
                // 桌面 UA：移动 UA 会被分流到没有登录入口的移动 H5
                userAgentString =
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
                        "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
                mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
                useWideViewPort = true
                loadWithOverviewMode = true
                setSupportZoom(true)
                builtInZoomControls = true
                displayZoomControls = false
                // QQ 互联登录是 window.open 弹窗，必须接管，否则点登录没反应
                setSupportMultipleWindows(true)
                javaScriptCanOpenWindowsAutomatically = true
            }
            webViewClient = object : WebViewClient() {
                override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                    progressBar.visibility = View.VISIBLE
                    setStatus("正在加载 ${describeUrl(url)}")
                }

                override fun onPageFinished(view: WebView?, url: String?) {
                    progressBar.visibility = View.GONE
                    setStatus("在页面里点「登录」完成登录，成功后自动保存\n${describeUrl(url)}")
                    CookieManager.getInstance().flush()
                    if (!tryCapture()) scheduleBlankCheck(url)
                }

                override fun onReceivedError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    error: WebResourceError?
                ) {
                    if (request?.isForMainFrame == true) {
                        val msg = "页面加载失败：${error?.description ?: "网络错误"}"
                        Log.w(TAG, "$msg url=${describeUrl(request.url?.toString())}")
                        setStatus("$msg\n正在尝试备用入口…")
                        switchEntry(auto = true)
                    }
                }

                override fun onReceivedHttpError(
                    view: WebView?,
                    request: WebResourceRequest?,
                    errorResponse: WebResourceResponse?
                ) {
                    if (request?.isForMainFrame == true) {
                        val code = errorResponse?.statusCode ?: 0
                        Log.w(TAG, "http $code url=${describeUrl(request.url?.toString())}")
                        setStatus("页面返回 HTTP $code，可点「换入口」重试\n${describeUrl(request.url?.toString())}")
                    }
                }
            }
            webChromeClient = object : WebChromeClient() {
                override fun onProgressChanged(view: WebView?, newProgress: Int) {
                    progressBar.progress = newProgress
                    if (newProgress >= 100) progressBar.visibility = View.GONE
                }

                /** 接管弹窗：把弹窗目标 URL 加载到主 WebView，避免点登录没反应。 */
                override fun onCreateWindow(
                    view: WebView?,
                    isDialog: Boolean,
                    isUserGesture: Boolean,
                    resultMsg: Message?
                ): Boolean {
                    val child = WebView(this@QqLoginActivity)
                    child.webViewClient = object : WebViewClient() {
                        override fun shouldOverrideUrlLoading(
                            childView: WebView?,
                            request: WebResourceRequest?
                        ): Boolean {
                            val target = request?.url?.toString()
                            if (!target.isNullOrEmpty()) {
                                Log.i(TAG, "popup -> ${describeUrl(target)}")
                                webView.loadUrl(target)
                            }
                            child.destroy()
                            return true
                        }
                    }
                    val transport = resultMsg?.obj as? WebView.WebViewTransport
                    transport?.webView = child
                    resultMsg?.sendToTarget()
                    return true
                }
            }
        }
        root.addView(webView)
        setContentView(root)
        root.requestApplyInsets()

        CookieManager.getInstance().setAcceptCookie(true)
        CookieManager.getInstance().setAcceptThirdPartyCookies(webView, true)
        loadEntry(0)
        handler.postDelayed(poller, 1500)
    }

    private fun setStatus(text: String) {
        statusView.text = text
    }

    /** 状态栏只显示域名+路径，不带查询参数（避免票据类参数出现在界面/日志）。 */
    private fun describeUrl(url: String?): String {
        if (url.isNullOrEmpty()) return ""
        return try {
            val uri = Uri.parse(url)
            "${uri.host ?: ""}${uri.path ?: ""}"
        } catch (e: Exception) {
            ""
        }
    }

    private fun loadEntry(index: Int) {
        entryIndex = index
        val entry = entries[index]
        setStatus("正在打开${entry.label}…\n${describeUrl(entry.url)}")
        webView.loadUrl(entry.url)
    }

    private fun switchEntry(auto: Boolean) {
        if (done) return
        val next = entryIndex + 1
        if (next >= entries.size) {
            setStatus("所有入口都试过了仍打不开。检查网络/VPN 后点「换入口」从头重试，或取消后稍后再试。")
            if (!auto) loadEntry(0)
            return
        }
        Toast.makeText(this, "切换到备用入口：${entries[next].label}", Toast.LENGTH_SHORT).show()
        loadEntry(next)
    }

    /** 页面加载完仍近乎空白时自动切备用入口（上一版白屏的自愈）。 */
    private fun scheduleBlankCheck(url: String?) {
        val token = ++blankCheckToken
        handler.postDelayed({
            if (done || token != blankCheckToken) return@postDelayed
            webView.evaluateJavascript(
                "(function(){var t=(document.body&&document.body.innerText)||'';" +
                    "return t.trim().length;})()"
            ) { result ->
                val len = result?.toIntOrNull() ?: -1
                if (!done && len in 0..20) {
                    Log.w(TAG, "blank page detected len=$len url=${describeUrl(url)}")
                    setStatus("页面打开了但是空白，正在切换备用入口…")
                    switchEntry(auto = true)
                }
            }
        }, 3000)
    }

    /**
     * 检测并保存登录 Cookie。需要 uin + (qm_keyst 或 qqmusic_key) 同时存在。
     * 若只有互联登录态（uin + p_skey）缺音乐票据，回 y.qq.com 首页一次让音乐侧换票。
     * @return 是否已捕获并结束页面
     */
    private fun tryCapture(): Boolean {
        if (done) return true
        val merged = mutableMapOf<String, String>()
        val cm = CookieManager.getInstance()
        for (domain in cookieDomains) {
            val raw = cm.getCookie(domain) ?: continue
            for (part in raw.split(';')) {
                val idx = part.indexOf('=')
                if (idx > 0) {
                    val k = part.substring(0, idx).trim()
                    val v = part.substring(idx + 1).trim()
                    if (k.isNotEmpty() && v.isNotEmpty()) merged[k] = v
                }
            }
        }
        val hasUin = !merged["uin"].isNullOrEmpty()
        val hasTicket = !merged["qm_keyst"].isNullOrEmpty() ||
            !merged["qqmusic_key"].isNullOrEmpty()
        if (!hasUin || !hasTicket) {
            if (hasUin && !merged["p_skey"].isNullOrEmpty() && !navigatedBackForTicket) {
                navigatedBackForTicket = true
                setStatus("已检测到 QQ 登录，正在回到 QQ 音乐完成换票…")
                webView.loadUrl("https://y.qq.com/")
            }
            return false
        }

        done = true
        handler.removeCallbacks(poller)
        CredentialStore.saveCookies(this, QqMusicSource.SOURCE_ID, merged)
        Toast.makeText(this, "QQ 音乐登录已保存", Toast.LENGTH_SHORT).show()
        setResult(RESULT_OK)
        finish()
        return true
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        if (webView.canGoBack()) webView.goBack() else finish()
    }

    override fun onDestroy() {
        handler.removeCallbacks(poller)
        webView.destroy()
        super.onDestroy()
    }

    companion object {
        private const val TAG = "SonicQqLogin"
    }
}
