package com.ning.sonic

import java.net.Inet4Address
import java.net.Inet6Address
import java.net.InetAddress
import java.net.URL

/**
 * 插件网络守卫（0.13，外部安全核对 P0 修复）：
 * 原生转发层在每一跳（含重定向）执行四道检查，任一命中即拦截并给出可读错误：
 * 1. 域名白名单：只允许导入确认时静态提取并展示过的域名（精确匹配或其子域）。
 * 2. 内网阻断：DNS 解析结果落在回环/私有/链路本地等地址段即拦截（防 SSRF/DNS rebinding）；
 *    插件 meta.allowPrivateNetwork=true（用户在设置页逐插件开启）时才放行内网，
 *    供自建局域网服务类插件使用，默认关闭。
 * 3. 禁止 HTTPS→HTTP 降级重定向。
 * 4. 凭证不得出现在 URL/请求体/请求头中（密码类 userVariables 本就不注入沙箱，
 *    这里再兜底拦截脚本以任何方式拼出的凭证值与 URL userinfo）。
 *
 * 已知残余风险：DNS 检查与 HttpURLConnection 实际连接之间存在 TOCTOU 窗口
 * （连接层会再次解析）；钉 IP 会破坏 TLS SNI/证书校验，故以「连接前紧邻检查 +
 * 白名单域名」为当前取舍，记录于 docs/ANDROID_PLAN.md 0.13 章。
 * 0.34.1 增加双重解析一致性检查（紧邻两次解析、任一结果含内网即拦截）缩小
 * rebinding 窗口；这只是缓解，TOCTOU 并未消除，不宣称已解。
 */
object PluginNetGuard {

    class BlockedException(message: String) : Exception(message)

    private val secretKeyPattern =
        Regex("""(?i)password|passwd|pwd|secret|token|cookie|credential|api[_-]?key|auth""")

    fun isSecretKey(key: String): Boolean = secretKeyPattern.containsMatchIn(key)

    /**
     * 白名单端点匹配（0.16.1 端口严格化）：域名精确或子域，且端口必须合规——
     * 条目指定端口时严格相等；未指定时只允许该 scheme 的默认端口
     * （http 80 / https 443）。预置源均为 https 默认端口，不受影响；
     * 插件字面量里写了非默认端口的，扫描提取的条目带端口、按指定端口放行。
     */
    fun endpointAllowed(url: URL, allowlist: Collection<String>): Boolean {
        val h = (url.host ?: "").lowercase().trim().trimEnd('.')
        if (h.isEmpty()) return false
        val defaultPort = if (url.protocol.equals("https", true)) 443 else 80
        val effectivePort = if (url.port == -1) defaultPort else url.port
        return allowlist.any { raw ->
            val entryRaw = raw.lowercase().trim()
            val entryHost = entryRaw.substringBefore(':').trimEnd('.')
            val entryPort = entryRaw.substringAfter(':', "").toIntOrNull()
            entryHost.isNotEmpty() &&
                (h == entryHost || h.endsWith(".$entryHost")) &&
                if (entryPort != null) effectivePort == entryPort
                else effectivePort == defaultPort
        }
    }

    fun isDowngrade(from: URL, to: URL): Boolean =
        from.protocol.equals("https", true) && to.protocol.equals("http", true)

    /** 文本中是否包含任一凭证值（过短的值不查，避免误伤）。 */
    fun containsSecret(text: String?, secrets: Collection<String>): Boolean {
        if (text.isNullOrEmpty()) return false
        return secrets.any { it.length >= 4 && text.contains(it) }
    }

    /** 地址是否为非公网地址（回环/私有/链路本地/CGNAT/组播/保留段）。 */
    fun isPrivateAddress(addr: InetAddress): Boolean {
        if (addr.isLoopbackAddress || addr.isLinkLocalAddress ||
            addr.isSiteLocalAddress || addr.isMulticastAddress || addr.isAnyLocalAddress
        ) return true
        val b = addr.address
        return when (addr) {
            is Inet4Address -> {
                val a = b[0].toInt() and 0xff
                val c = b[1].toInt() and 0xff
                a == 0 || a == 10 || a == 127 ||
                    (a == 172 && c in 16..31) ||
                    (a == 192 && c == 168) ||
                    (a == 169 && c == 254) ||
                    (a == 100 && c in 64..127) || // CGNAT 100.64.0.0/10
                    (a == 192 && c == 0) || // 192.0.0.0/24 IETF 保留
                    (a == 198 && (c == 18 || c == 19)) || // 基准测试段
                    a >= 240 // 保留段（含广播）
            }
            is Inet6Address -> {
                val first = b[0].toInt() and 0xff
                val second = b[1].toInt() and 0xff
                // fc00::/7 唯一本地、fe80::/10 链路本地
                (first and 0xfe) == 0xfc || (first == 0xfe && (second and 0xc0) == 0x80)
            }
            else -> true // 未知地址类型按不安全处理
        }
    }

    /**
     * 校验一跳请求目标。allowlist 为 null 时跳过域名白名单
     * （导入链接下载场景：用户主动粘贴的 https 链接，只做内网/降级检查）。
     * 拦截时抛 BlockedException，消息可直接展示给用户。
     */
    fun checkHop(
        url: URL,
        allowlist: Collection<String>?,
        allowPrivateNetwork: Boolean,
        secrets: Collection<String>,
        body: String?,
        headerValues: Collection<String>
    ) {
        if (url.protocol != "http" && url.protocol != "https") {
            throw BlockedException("插件网络被拦截：只允许 http/https（${url.protocol}）")
        }
        if (!url.userInfo.isNullOrEmpty()) {
            throw BlockedException("插件网络被拦截：URL 不得携带账号密码（userinfo）")
        }
        val host = url.host ?: ""
        if (allowlist != null && !endpointAllowed(url, allowlist)) {
            throw BlockedException(
                "插件网络被拦截：$host:${if (url.port == -1) url.defaultPort else url.port} 不在导入确认的白名单内（域名或端口不符）" +
                    "（白名单：${allowlist.joinToString("、").ifEmpty { "无" }}）"
            )
        }
        if (containsSecret(url.toString(), secrets) ||
            containsSecret(body, secrets) ||
            headerValues.any { containsSecret(it, secrets) }
        ) {
            throw BlockedException("插件网络被拦截：请求中包含凭证值，已阻止外发")
        }
        if (!allowPrivateNetwork) checkPublicHost(host)
    }

    /**
     * 私网拦截（0.38 播放流/封面复用）：双重解析，任一含内网即拦截。
     * 只拦私网/回环/链路本地/CGNAT/保留段，不套域名白名单（播放 CDN
     * 常不在插件扫描白名单，套白名单误杀）。TOCTOU 残余见文件头，不宣称根治。
     */
    fun checkPublicHost(host: String) {
        if (host.isEmpty()) throw BlockedException("网络被拦截：地址缺少主机名")
        val h = host.lowercase().trimEnd('.')
        if (h == "localhost" || h.endsWith(".local")) {
            throw BlockedException("网络被拦截：$host 为本地地址（防 SSRF）")
        }
        // 公网判定缓存 5 分钟（封面/播放流每首都要查，避免切歌等 DNS）
        val now = System.currentTimeMillis()
        if ((publicHostCache[h] ?: 0L) > now) return
        val first = InetAddress.getAllByName(host)
        val second = InetAddress.getAllByName(host)
        if (first.isEmpty() || second.isEmpty() ||
            (first + second).any { isPrivateAddress(it) }
        ) {
            throw BlockedException(
                "网络被拦截：$host 解析到内网/回环地址（防 SSRF）；" +
                    "自建局域网服务类插件可在设置页为该插件开启「允许局域网」"
            )
        }
        publicHostCache[h] = now + 5 * 60_000L
    }

    private val publicHostCache = java.util.concurrent.ConcurrentHashMap<String, Long>()
}
