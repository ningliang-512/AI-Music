package com.ning.sonic

import android.content.Context
import android.net.Uri

/**
 * 原生取链 parity（0.45，三缺口审查修订顺序第 1 步）。
 *
 * 目的：在不切换播放主路径的前提下，把 JS 侧 sdk.js resolveUrl +
 * quality.js cap 换算 + audio-validation.js 完整性判定逐项复刻到原生，
 * 为下一步命令式队列 / Service 自动切歌做准备。本批主路径仍走 JS 取链，
 * 本类暂无生产调用方（影子能力），行为以共享 fixture
 * test/fixtures/resolve-parity.json 与 JS 双端对比测试锁定。
 *
 * 红线不变：只播账号权益内内容；preview 一律抛 PLATFORM_PREVIEW_ONLY
 * 不冒充完整曲；无地址抛 PLATFORM_NO_STREAM；headers 由音源静态派生
 * （QQ/网易云 CDN 防盗链 Referer/UA），不进队列快照/备份。
 *
 * 线程：resolve() 内部走四音源 handle() 的同步网络请求，必须在后台线程调用。
 */
object NativeResolver {

    data class Request(
        val source: String,
        val sourceId: String,
        val mediaMid: String? = null,
        /** 用户音质档位 lossless/high/standard（quality.js normalizeTier 语义）。 */
        val tier: String = "lossless",
        /** 降档重试计数（player.js qualityCap），与 baseCap 相加为 effectiveCap。 */
        val retryCap: Int = 0,
        val expectedDurationSec: Double = 0.0,
        val access: String? = null,
    )

    data class Result(
        val url: String,
        val altUrls: List<String>,
        val qualityLabel: String?,
        val headers: Map<String, String>,
        /** 本次实际下发的 effectiveCap（0 表示未下发 cap 参数）。 */
        val cap: Int,
        /** 本次组装的取链参数（无凭证，供 parity 对比/诊断）。 */
        val params: Map<String, String>,
    ) {
        /** 播放失败重试顺序与 player.js 一致：先同档 altUrls，再降档。 */
        fun candidates(): List<String> =
            (listOf(url) + altUrls).filter { it.startsWith("http://", true) || it.startsWith("https://", true) }
    }

    class ResolveException(
        val code: String,
        message: String,
        val retriable: Boolean = false,
    ) : Exception(message)

    val SUPPORTED = setOf("qqmusic", "netease", "bodian", "kuwo")

    private val NAMES = mapOf(
        "qqmusic" to "QQ 音乐",
        "netease" to "网易云音乐",
        "bodian" to "波点音乐",
        "kuwo" to "酷我音乐",
    )

    // config.js streamHeaders 静态派生：网易云 music.126.net 实测无 Referer 403。
    private const val UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

    fun streamHeaders(source: String): Map<String, String> = when (source) {
        "netease" -> mapOf("Referer" to "https://music.163.com/", "User-Agent" to UA)
        "qqmusic" -> mapOf("Referer" to "https://y.qq.com/", "User-Agent" to UA)
        else -> emptyMap()
    }

    // ---- quality.js cap 换算复刻 ----
    private val BASE_CAP = mapOf(
        "qqmusic" to mapOf("lossless" to 0, "high" to 1, "standard" to 3),
        "netease" to mapOf("lossless" to 0, "high" to 1, "standard" to 2),
        "bodian" to mapOf("lossless" to 0, "high" to 1, "standard" to 3),
        "kuwo" to mapOf("lossless" to 0, "high" to 0, "standard" to 1),
    )
    private val TIER_COUNT = mapOf("qqmusic" to 4, "netease" to 3, "bodian" to 4, "kuwo" to 2)

    fun normalizeTier(tier: String?): String =
        if (tier == "high" || tier == "standard") tier else "lossless"

    fun baseCap(source: String, tier: String?): Int =
        BASE_CAP[source]?.get(normalizeTier(tier)) ?: 0

    fun effectiveCap(source: String, tier: String?, retryCap: Int = 0): Int =
        baseCap(source, tier) + maxOf(0, retryCap)

    fun maxDowngradeRetries(source: String, tier: String?): Int {
        val count = TIER_COUNT[source] ?: return 0
        return maxOf(0, count - 1 - baseCap(source, tier))
    }

    /** 降档重试的下一请求；已到最低档返回 null（player.js error 分支语义）。 */
    fun downgrade(req: Request): Request? =
        if (req.retryCap < maxDowngradeRetries(req.source, req.tier)) {
            req.copy(retryCap = req.retryCap + 1)
        } else {
            null
        }

    // ---- sdk.js resolveUrl 参数组装复刻 ----
    fun buildParams(req: Request): Map<String, String> {
        val idParam = if (req.source == "qqmusic") "songmid" else "id"
        val params = linkedMapOf(idParam to req.sourceId)
        if (!req.mediaMid.isNullOrEmpty()) params["mediamid"] = req.mediaMid
        val cap = effectiveCap(req.source, req.tier, req.retryCap)
        if (cap > 0) params["cap"] = cap.toString()
        return params
    }

    /**
     * sdk.js processStreamResponse 复刻：quality/altUrls/headers 先挂载语义
     * 由 Result 承载（preview 抛错时 JS 已挂到 track 上，原生以异常携带同等信息
     * 不做；调用方只需错误码）。error 响应与 apiRequest 一致透传 code/message。
     */
    fun processResponse(req: Request, jsonText: String): Result {
        val name = NAMES[req.source] ?: req.source
        val root = try {
            MiniJson.parse(jsonText) as? Map<*, *>
        } catch (e: Exception) {
            null
        } ?: throw ResolveException("PLATFORM_BAD_RESPONSE", "$name 取链响应不是合法 JSON")
        val error = root["error"] as? Map<*, *>
        val errMsg = error?.get("message") as? String
        if (!errMsg.isNullOrEmpty()) {
            val code = (error["code"] as? String)?.ifEmpty { "PLATFORM_ERROR" } ?: "PLATFORM_ERROR"
            throw ResolveException(code, errMsg, retriable = false)
        }
        val data = root["data"] as? Map<*, *> ?: emptyMap<Any, Any>()
        val quality = (data["quality"] as? String)?.ifEmpty { null }
        val altUrls = (data["altUrls"] as? List<*>)
            ?.filterIsInstance<String>() ?: emptyList()
        if (data["preview"] == true) {
            throw ResolveException(
                "PLATFORM_PREVIEW_ONLY",
                "$name 仅返回试听片段：当前账号无该曲目完整播放权益",
                retriable = false,
            )
        }
        val url = data["url"] as? String
        if (url.isNullOrEmpty() ||
            !(url.startsWith("http://", true) || url.startsWith("https://", true))
        ) {
            throw ResolveException(
                "PLATFORM_NO_STREAM",
                "$name 未返回可播放地址：该曲目可能需要有效会员授权，或不在你申请到的接口范围内",
                retriable = false,
            )
        }
        return Result(
            url = url,
            altUrls = altUrls,
            qualityLabel = quality,
            headers = streamHeaders(req.source),
            cap = effectiveCap(req.source, req.tier, req.retryCap),
            params = buildParams(req),
        )
    }

    /** sdk.js throttle 复刻：同平台最小间隔 220ms，时钟/睡眠可注入供测试。 */
    class Throttle(
        private val minIntervalMs: Long = 220,
        private val clock: () -> Long = { System.currentTimeMillis() },
        private val sleeper: (Long) -> Unit = { Thread.sleep(it) },
    ) {
        private val lastCallAt = HashMap<String, Long>()

        @Synchronized
        fun await(platformId: String) {
            val now = clock()
            val last = lastCallAt[platformId] ?: 0L
            val wait = minIntervalMs - (now - last)
            if (wait > 0) sleeper(wait)
            lastCallAt[platformId] = clock()
        }
    }

    private val sharedThrottle = Throttle()

    /**
     * 可注入 handler 的取链（测试与影子对比入口）。
     * handler 收到 (source, params)，返回音源 handle() 的 JSON 字符串。
     */
    fun resolveWith(
        req: Request,
        throttle: Throttle? = sharedThrottle,
        handler: (String, Map<String, String>) -> String,
    ): Result {
        if (req.source !in SUPPORTED) {
            throw ResolveException(
                "PLATFORM_NOT_CONFIGURED",
                "${req.source} 不是内置音源，原生取链不支持",
                retriable = false,
            )
        }
        throttle?.await(req.source)
        return processResponse(req, handler(req.source, buildParams(req)))
    }

    /** 生产入口：复用四音源 handle(context, uri)，与 WebView 拦截器同一路径。后台线程调用。 */
    fun resolve(context: Context, req: Request): Result =
        resolveWith(req) { source, params ->
            val builder = Uri.Builder()
                .scheme("https")
                .authority("appassets.androidplatform.net")
                .path("/api/$source/song/url")
            params.forEach { (k, v) -> builder.appendQueryParameter(k, v) }
            val uri = builder.build()
            when (source) {
                "qqmusic" -> QqMusicSource.handle(context, uri)
                "netease" -> NeteaseSource.handle(context, uri)
                "bodian" -> BodianSource.handle(context, uri)
                else -> KuwoSource.handle(context, uri)
            }
        }

    // ---- audio-validation.js 完整性判定复刻（最小完整性校验） ----
    data class Integrity(
        val status: String,
        val code: String,
        val shouldFallback: Boolean,
        val expectedDuration: Double,
        val actualDuration: Double,
    )

    fun isExemptSource(source: String): Boolean =
        source == "local" || source == "demo" ||
            source.startsWith("plugin:") || source.startsWith("lx:") ||
            source.startsWith("custom")

    fun labeledBitrateFloor(qualityLabel: String?): Int {
        val q = qualityLabel ?: ""
        return when {
            q.contains("320") -> 256
            q.contains("192") -> 160
            q.contains("128") -> 96
            else -> 0
        }
    }

    fun validateIntegrity(
        expectedDuration: Double,
        actualDuration: Double,
        access: String? = null,
        source: String = "",
        qualityLabel: String? = null,
        bitrateKbps: Int = 0,
        ended: Boolean = false,
    ): Integrity {
        val expected = if (expectedDuration.isFinite()) expectedDuration else 0.0
        val actual = if (actualDuration.isFinite()) actualDuration else 0.0
        fun r(status: String, code: String, fb: Boolean = false) =
            Integrity(status, code, fb, expected, actual)
        if (isExemptSource(source)) return r("EXEMPT", "")
        if (expected <= 0 || actual <= 0) return r("UNKNOWN", "")
        val shortBy = expected - actual
        val clearlyShort = actual / expected < 0.8 && shortBy >= 15
        if (clearlyShort) {
            if (ended) return r("TRUNCATED", "AUDIO_TRUNCATED", fb = true)
            if (access == "preview" || (actual <= 45 && expected >= 120)) {
                return r("PREVIEW_CONFIRMED", "AUDIO_PREVIEW_DETECTED", fb = true)
            }
            return r("SUSPECT_PREVIEW", "AUDIO_DURATION_MISMATCH")
        }
        val floor = labeledBitrateFloor(qualityLabel)
        if (floor > 0 && bitrateKbps > 0 && bitrateKbps < floor) {
            return r("QUALITY_MISMATCH", "AUDIO_QUALITY_MISMATCH")
        }
        return r("VALID", "")
    }
}

/**
 * 最小 JSON 解析（对象/数组/字符串/数字/布尔/null），供 NativeResolver 与
 * JVM 单测共用，避免 org.json 在本地单测中是 stub。只解析不序列化；
 * 输入为自家音源 handle() 的响应与测试 fixture，不处理不可信大输入
 * （深度上限 64，超限抛错由调用方映射为 PLATFORM_BAD_RESPONSE）。
 */
internal object MiniJson {
    fun parse(text: String): Any? {
        val p = Parser(text)
        val v = p.value(0)
        p.ws()
        if (!p.end()) throw IllegalArgumentException("trailing content")
        return v
    }

    private class Parser(private val s: String) {
        private var i = 0
        fun end() = i >= s.length
        fun ws() { while (i < s.length && s[i] in " \t\r\n") i++ }
        private fun peek(): Char {
            ws()
            if (end()) throw IllegalArgumentException("unexpected end")
            return s[i]
        }

        fun value(depth: Int): Any? {
            if (depth > 64) throw IllegalArgumentException("too deep")
            return when (peek()) {
                '{' -> obj(depth)
                '[' -> arr(depth)
                '"' -> str()
                't' -> lit("true", true)
                'f' -> lit("false", false)
                'n' -> lit("null", null)
                else -> num()
            }
        }

        private fun lit(word: String, v: Any?): Any? {
            if (!s.startsWith(word, i)) throw IllegalArgumentException("bad literal")
            i += word.length
            return v
        }

        private fun obj(depth: Int): Map<String, Any?> {
            i++ // {
            val out = LinkedHashMap<String, Any?>()
            if (peek() == '}') { i++; return out }
            while (true) {
                val k = str()
                if (peek() != ':') throw IllegalArgumentException("expected :")
                i++
                out[k] = value(depth + 1)
                when (peek()) {
                    ',' -> i++
                    '}' -> { i++; return out }
                    else -> throw IllegalArgumentException("expected , or }")
                }
            }
        }

        private fun arr(depth: Int): List<Any?> {
            i++ // [
            val out = ArrayList<Any?>()
            if (peek() == ']') { i++; return out }
            while (true) {
                out.add(value(depth + 1))
                when (peek()) {
                    ',' -> i++
                    ']' -> { i++; return out }
                    else -> throw IllegalArgumentException("expected , or ]")
                }
            }
        }

        private fun str(): String {
            if (peek() != '"') throw IllegalArgumentException("expected string")
            i++
            val sb = StringBuilder()
            while (i < s.length) {
                val c = s[i++]
                when (c) {
                    '"' -> return sb.toString()
                    '\\' -> {
                        if (i >= s.length) break
                        when (val e = s[i++]) {
                            '"', '\\', '/' -> sb.append(e)
                            'b' -> sb.append('\b')
                            'f' -> sb.append('\u000C')
                            'n' -> sb.append('\n')
                            'r' -> sb.append('\r')
                            't' -> sb.append('\t')
                            'u' -> {
                                if (i + 4 > s.length) throw IllegalArgumentException("bad \\u")
                                sb.append(s.substring(i, i + 4).toInt(16).toChar())
                                i += 4
                            }
                            else -> throw IllegalArgumentException("bad escape $e")
                        }
                    }
                    else -> sb.append(c)
                }
            }
            throw IllegalArgumentException("unterminated string")
        }

        private fun num(): Double {
            val start = i
            while (i < s.length && s[i] in "-+0123456789.eE") i++
            if (start == i) throw IllegalArgumentException("bad value")
            return s.substring(start, i).toDouble()
        }
    }
}
