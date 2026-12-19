package com.ning.sonic

import android.annotation.SuppressLint
import android.app.Activity
import android.net.Uri
import android.os.Bundle
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import android.widget.TextView

/**
 * 官方外链播放器（0.17.1）：独立 Activity + 独立 WebView，绝不注入
 * SonicNative。addJavascriptInterface 注入对象对 WebView 内所有 frame
 * 可见且原生端无法判断调用方，第三方 iframe 因此不能与主 UI 共用
 * 带桥 WebView。仅放行网易云官方 outchain/player 地址，导航锁死
 * music.163.com，文件/内容访问关闭，混合内容禁止。
 */
class OutchainActivity : Activity() {

    private var webView: WebView? = null

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val url = intent.getStringExtra(EXTRA_URL).orEmpty()
        if (!isAllowedOutchainUrl(url)) {
            finish()
            return
        }
        val root = FrameLayout(this).apply { setPadding(0, 110, 0, 0) }
        val title = TextView(this).apply {
            text = "网易云音乐 · 官方外链播放器"
            textSize = 16f
            setPadding(48, 36, 48, 24)
        }
        root.addView(title, FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT,
            FrameLayout.LayoutParams.WRAP_CONTENT
        ))
        val wv = WebView(this)
        webView = wv
        wv.settings.apply {
            javaScriptEnabled = true // 官方播放器需要 JS；本 WebView 无任何原生桥
            domStorageEnabled = true // 官方播放器需要；本 WebView 无桥，存储与主 UI 隔离
            databaseEnabled = false
            allowFileAccess = false
            allowContentAccess = false
            mediaPlaybackRequiresUserGesture = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        wv.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(
                view: WebView, request: WebResourceRequest
            ): Boolean {
                // 导航锁死官方域；跳出即拦截，不跟随到任意站点。
                // 官方播放器会 302 到 http://music.163.com/m/outchain/...，
                // cleartext 全禁下直接加载失败，升级回 https 再加载。
                val u = request.url
                if (u.host == "music.163.com" && u.scheme == "http") {
                    view.loadUrl(u.buildUpon().scheme("https").build().toString())
                    return true
                }
                return u.host != "music.163.com"
            }
        }
        val lp = FrameLayout.LayoutParams(
            FrameLayout.LayoutParams.MATCH_PARENT, 420
        ).apply { topMargin = 150 }
        root.addView(wv, lp)
        setContentView(root)
        // 移动 UA 下官方会把 /outchain/player 302 到 http 的 /m/outchain/player，
        // 服务端重定向不保证走 shouldOverrideUrlLoading，cleartext 全禁会直接失败；
        // 直接加载 https 的 /m/ 路径。
        wv.loadUrl(url.replace("/outchain/player", "/m/outchain/player"))
    }

    override fun onDestroy() {
        webView?.apply { stopLoading(); destroy() }
        webView = null
        super.onDestroy()
    }

    companion object {
        const val EXTRA_URL = "outchain_url"

        /** 只认网易云官方外链播放器地址（https + 固定域/路径 + 数字 id）。 */
        fun isAllowedOutchainUrl(url: String): Boolean {
            val uri = try { Uri.parse(url) } catch (_: Exception) { return false }
            if (uri.scheme != "https" || uri.host != "music.163.com") return false
            if (uri.path != "/outchain/player") return false
            val id = uri.getQueryParameter("id") ?: return false
            return id.isNotEmpty() && id.all { it.isDigit() }
        }
    }
}
