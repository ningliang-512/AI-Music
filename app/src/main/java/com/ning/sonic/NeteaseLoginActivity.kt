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
 * 网易云音乐应用内登录。桌面 UA 打开 music.163.com（右上角「登录」，
 * 支持手机号/扫码/邮箱），接管 window.open 弹窗，多入口兜底 +
 * 加载/错误可见提示（与 QQ 登录页同构，避免白屏无反馈）。
 *
 * 登录后从 CookieManager 捕获 MUSIC_U（+__csrf），经 CredentialStore
 * 加密保存。凭证不进 JS、不写日志（状态栏只显示域名+路径）。
 * 未登录也能搜索/播免费曲，登录只为账号权益音质与曲库。
 */
class NeteaseLoginActivity : Activity() {

    private lateinit var webView: WebView
    private lateinit var statusView: TextView
    private lateinit var progressBar: ProgressBar
    private val handler = Handler(Looper.getMainLooper())
    private var done = false
    private var entryIndex = 0
    private var blankCheckToken = 0

    private data class Entry(val label: String, val url: String)

    private val entries = listOf(
        Entry("网易云首页（桌面版）", "https://music.163.com/"),
        Entry("我的音乐", "https://music.163.com/#/my"),
        Entry("移动版", "https://music.163.com/m/")
    )

    private val cookieDomains = listOf(
        "https://music.163.com",
        "https://163.com"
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
                        this@NeteaseLoginActivity,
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
                userAgentString =
                    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
                        "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
                mixedContentMode = WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
                useWideViewPort = true
                loadWithOverviewMode = true
                setSupportZoom(true)
                builtInZoomControls = true
                displayZoomControls = false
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

                override fun onCreateWindow(
                    view: WebView?,
                    isDialog: Boolean,
                    isUserGesture: Boolean,
                    resultMsg: Message?
                ): Boolean {
                    val child = WebView(this@NeteaseLoginActivity)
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

    /** 检测并保存登录 Cookie：需要 MUSIC_U。 */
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
        if (merged["MUSIC_U"].isNullOrEmpty()) return false

        done = true
        handler.removeCallbacks(poller)
        // 只保留请求需要的键，不囤积无关 Cookie
        val keep = merged.filterKeys {
            it in setOf("MUSIC_U", "__csrf", "MUSIC_A", "os", "appver")
        }
        CredentialStore.saveCookies(this, NeteaseSource.SOURCE_ID, keep)
        Toast.makeText(this, "网易云登录已保存", Toast.LENGTH_SHORT).show()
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
        private const val TAG = "SonicNeteaseLogin"
    }
}
