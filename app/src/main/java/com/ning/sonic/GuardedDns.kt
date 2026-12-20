package com.ning.sonic

import okhttp3.Dns
import okhttp3.OkHttpClient
import java.net.InetAddress
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit

/**
 * 0.42 TOCTOU 根治：OkHttp 自定义 Dns。
 * 解析发生在连接建立时，检查与连接用同一批 IP——只把已检查的公网 IP
 * 交给 OkHttp 连接，DNS 重绑定没有第二次解析可钻。OkHttp 仍以原始
 * hostname 做 TLS SNI 与证书主机名校验，不受固定 IP 影响。
 * allowPrivate=true（用户逐插件开启「允许局域网」）时不拦截。
 * 注意：OkHttp 对 IP 字面量 host 不走 Dns，字面量私网由
 * PluginNetGuard.checkLiteralHost 在请求前拦截，两处合起来才完整。
 */
class GuardedDns(
    private val allowPrivate: () -> Boolean,
    private val resolver: (String) -> List<InetAddress> = { Dns.SYSTEM.lookup(it) }
) : Dns {
    override fun lookup(hostname: String): List<InetAddress> {
        val h = hostname.lowercase().trimEnd('.')
        if (!allowPrivate() && (h == "localhost" || h.endsWith(".local"))) {
            throw UnknownHostException(
                "网络被拦截：$hostname 为本地地址（防 SSRF）")
        }
        val addrs = resolver(hostname)
        if (addrs.isEmpty()) throw UnknownHostException("无法解析 $hostname")
        if (!allowPrivate() && addrs.any { PluginNetGuard.isPrivateAddress(it) }) {
            throw UnknownHostException(
                "网络被拦截：$hostname 解析到内网/回环地址（防 SSRF）；" +
                    "自建局域网服务类插件可在设置页为该插件开启「允许局域网」")
        }
        return addrs
    }
}

/** 带 GuardedDns 的 OkHttp 客户端工厂。每次请求新建客户端：
 * 不复用连接池，避免「允许局域网」关闭后旧私网连接被复用，
 * 也与原 HttpURLConnection 无池行为一致。重定向一律手动逐跳。 */
object PinnedHttp {
    fun client(
        allowPrivate: () -> Boolean,
        connectTimeoutMs: Long,
        readTimeoutMs: Long
    ): OkHttpClient = OkHttpClient.Builder()
        .dns(GuardedDns(allowPrivate))
        .connectTimeout(connectTimeoutMs, TimeUnit.MILLISECONDS)
        .readTimeout(readTimeoutMs, TimeUnit.MILLISECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .build()
}
