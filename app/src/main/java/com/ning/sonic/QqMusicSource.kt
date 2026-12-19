package com.ning.sonic

import android.content.Context
import android.net.Uri
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedReader
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/**
 * QQ 音乐音源（原生层）：移植自电脑端 qqmusic-local/server.cjs 的
 * /search 与 /song/url，手机直连 u.y.qq.com，不再依赖 localhost 代理。
 *
 * 对 Web UI 暴露的 JSON 形状与 samples/qqmusic-local.json 字段映射兼容：
 *   搜索  {data:{songs:[{id,title,artist,album,duration,artwork,fee}],total}}
 *   取流  {data:{url,quality,preview}}
 *   错误  {error:{code,message}}（HTTP 200，由 sdk.js 转成 AppError 显示）
 *
 * 只播放账号自身权益内的内容：音质按权益从高到低探测降档；
 * 仅试听片段时明确报错，不冒充完整曲。不做导出/解密/绕权益。
 */
object QqMusicSource {

    private const val TAG = "SonicQQ"
    const val SOURCE_ID = "qqmusic"

    private const val UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

    class QqException(val code: String, message: String) : Exception(message)

    // 音质档位：filename 前缀 -> (扩展名, 展示名)。按权益从高到低探测。
    private val QUALITY_TIERS = listOf(
        Triple("F000", "flac", "FLAC 无损"),
        Triple("M800", "mp3", "320k MP3"),
        Triple("C600", "m4a", "192k AAC"),
        Triple("M500", "mp3", "128k MP3"),
        Triple("C400", "m4a", "96k AAC")
    )

    private fun cookies(context: Context): Map<String, String> =
        CredentialStore.cookies(context, SOURCE_ID)

    private fun uin(context: Context): String =
        cookies(context)["uin"]?.trimStart('o', 'O')?.ifEmpty { "0" } ?: "0"

    /** 是否已登录（有 uin 且有任一登录票据）。不暴露票据本身。 */
    fun isLoggedIn(context: Context): Boolean {
        val c = cookies(context)
        return !c["uin"].isNullOrEmpty() &&
            (!c["qm_keyst"].isNullOrEmpty() || !c["qqmusic_key"].isNullOrEmpty())
    }

    /** 给 UI 的登录状态：只含是否登录与脱敏账号，不含任何票据。 */
    fun statusJson(context: Context): JSONObject {
        val loggedIn = isLoggedIn(context)
        val masked = if (loggedIn) {
            val u = uin(context)
            if (u.length > 4) u.take(2) + "***" + u.takeLast(2) else "***"
        } else ""
        return JSONObject()
            .put("loggedIn", loggedIn)
            .put("account", masked)
    }

    fun errorJson(code: String, message: String): JSONObject =
        JSONObject().put("error", JSONObject().put("code", code).put("message", message))

    /** 路由 /api/qqmusic/ 请求，返回 JSON 字符串。调用方在拦截线程执行，可同步联网。 */
    fun handle(context: Context, uri: Uri): String {
        return try {
            when (uri.path) {
                "/api/qqmusic/search" -> search(
                    context,
                    uri.getQueryParameter("key")?.trim().orEmpty(),
                    uri.getQueryParameter("limit")?.toIntOrNull() ?: 20,
                    uri.getQueryParameter("page")?.toIntOrNull() ?: 1
                )
                "/api/qqmusic/song/url" -> songUrl(
                    context,
                    uri.getQueryParameter("songmid")?.trim().orEmpty(),
                    uri.getQueryParameter("cap")?.toIntOrNull() ?: 0,
                    uri.getQueryParameter("mediamid")?.trim().orEmpty()
                )
                "/api/qqmusic/lyric" -> lyric(
                    context,
                    uri.getQueryParameter("songmid")?.trim().orEmpty()
                )
                "/api/qqmusic/status" -> JSONObject().put("data", statusJson(context))
                else -> errorJson("QQ_NOT_FOUND", "QQ 音乐：未知接口")
            }.toString()
        } catch (e: QqException) {
            errorJson(e.code, e.message ?: "QQ 音乐请求失败").toString()
        } catch (e: Exception) {
            Log.w(TAG, "qq request failed: ${e.javaClass.simpleName}")
            errorJson("QQ_NETWORK", "QQ 音乐网络请求失败，请检查网络后重试").toString()
        }
    }

    private fun requireLogin(context: Context) {
        if (!isLoggedIn(context)) {
            throw QqException("QQ_NOT_LOGGED_IN", "QQ 音乐未登录：请到设置页登录后再搜索/播放")
        }
    }

    /** 搜索条目权益：pay.pay_play/pay_month>0 视为需会员（fee=1），其余 0。 */
    private fun qqFee(s: JSONObject): Int {
        val pay = s.optJSONObject("pay") ?: return 0
        return if (pay.optInt("pay_play", 0) > 0 || pay.optInt("pay_month", 0) > 0) 1 else 0
    }

    private fun search(context: Context, key: String, limitRaw: Int, pageRaw: Int): JSONObject {
        if (key.isEmpty()) throw QqException("QQ_INVALID_KEY", "QQ 音乐：缺少搜索关键词")
        requireLogin(context)
        val limit = limitRaw.coerceIn(1, 50)
        val page = pageRaw.coerceAtLeast(1)

        val payload = JSONObject()
            .put("comm", JSONObject().put("ct", "19").put("cv", "1859").put("uin", uin(context)))
            .put(
                "req_0", JSONObject()
                    .put("module", "music.search.SearchCgiService")
                    .put("method", "DoSearchForQQMusicDesktop")
                    .put(
                        "param", JSONObject()
                            .put("query", key)
                            .put("page_num", page)
                            .put("num_per_page", limit)
                            .put("search_type", 0)
                            .put("grp", 1)
                    )
            )
        val json = callMusicu(context, payload)
        val data = json.optJSONObject("req_0")?.optJSONObject("data")
        val list = data?.optJSONObject("body")?.optJSONObject("song")?.optJSONArray("list")
            ?: JSONArray()
        val songs = JSONArray()
        for (i in 0 until list.length()) {
            val s = list.optJSONObject(i) ?: continue
            val singers = s.optJSONArray("singer")
            val artist = buildString {
                if (singers != null) {
                    for (j in 0 until singers.length()) {
                        val name = singers.optJSONObject(j)?.optString("name").orEmpty()
                        if (name.isNotEmpty()) {
                            if (isNotEmpty()) append('/')
                            append(name)
                        }
                    }
                }
            }.ifEmpty { "未知艺人" }
            val album = s.optJSONObject("album")
            val albumMid = album?.optString("mid").orEmpty()
            songs.put(
                JSONObject()
                    .put("id", s.optString("mid").ifEmpty { s.optString("songmid") })
                    .put(
                        "title",
                        s.optString("title").ifEmpty { s.optString("name") }
                            .ifEmpty { s.optString("songname") }.ifEmpty { "未知曲目" }
                    )
                    .put("artist", artist)
                    .put("album", album?.optString("name").orEmpty())
                    .put("albummid", albumMid)
                    .put(
                        "mediaMid",
                        s.optJSONObject("file")?.optString("media_mid").orEmpty()
                            .ifEmpty { s.optString("media_mid") }
                    )
                    .put("duration", s.optInt("interval", 0))
                    // 权益标注（0.10）：pay 字段表明需会员时 fee=1，判断不了为 0 不乱标
                    .put("fee", qqFee(s))
                    .put(
                        "artwork",
                        if (albumMid.isNotEmpty())
                            "https://y.qq.com/music/photo_new/T002R300x300M000$albumMid.jpg"
                        else ""
                    )
            )
        }
        val total = data?.optJSONObject("meta")?.optInt("sum", songs.length()) ?: songs.length()
        return JSONObject().put(
            "data", JSONObject().put("songs", songs).put("total", total)
        )
    }

    private fun songUrl(context: Context, songmid: String, cap: Int = 0, mediaMid: String = ""): JSONObject {
        if (!songmid.matches(Regex("[0-9A-Za-z]+"))) {
            throw QqException("QQ_INVALID_ID", "QQ 音乐：缺少合法的 songmid")
        }
        requireLogin(context)

        // 一次请求带全部档位 filename，按顺序取第一个有 purl 的（权益内最高档）。
        // cap>0 为播放失败后的降档重试：跳过最高 cap 个档位（如 FLAC 直链 Source error）。
        val tiers = QUALITY_TIERS.drop(cap.coerceIn(0, QUALITY_TIERS.size - 1))
        val filenames = JSONArray()
        val songmids = JSONArray()
        val songtypes = JSONArray()
        // filename 必须用 media_mid 拼（与 songmid 常不同，用错会拿到 purl 但 CDN 404）
        val fileMid = mediaMid.ifEmpty { songmid }
        for ((prefix, ext, _) in tiers) {
            filenames.put("$prefix$fileMid.$ext")
            songmids.put(songmid)
            songtypes.put(0)
        }
        val tiered = callMusicu(context, vkeyPayload(context, songmids, songtypes, filenames))
        pickStream(tiered, tiers.map { it.third })?.let { return it }

        // 档位探测无结果时回退到与旧代理一致的无 filename 请求（默认档）
        val plain = callMusicu(
            context,
            vkeyPayload(context, JSONArray().put(songmid), JSONArray().put(0), null)
        )
        pickStream(plain, listOf("标准音质"))?.let { return it }

        throw QqException(
            "QQ_NO_STREAM",
            "QQ 音乐无可用播放地址：该曲目可能需要会员权益、数字专辑购买或已下架"
        )
    }

    private fun vkeyPayload(
        context: Context,
        songmids: JSONArray,
        songtypes: JSONArray,
        filenames: JSONArray?
    ): JSONObject {
        val param = JSONObject()
            .put("guid", "10000")
            .put("songmid", songmids)
            .put("songtype", songtypes)
            .put("uin", uin(context))
            .put("loginflag", 1)
            .put("platform", "20")
        if (filenames != null) param.put("filename", filenames)
        return JSONObject()
            .put(
                "req_0", JSONObject()
                    .put("module", "vkey.GetVkeyServer")
                    .put("method", "CgiGetVkey")
                    .put("param", param)
            )
            .put(
                "comm", JSONObject()
                    .put("uin", uin(context))
                    .put("format", "json")
                    .put("ct", 24)
                    .put("cv", 0)
            )
    }

    /**
     * 从 vkey 响应挑播放地址。labels 与 midurlinfo 下标对应。
     * 试听片段（filename 以 RS02 开头）不返回地址，明确报错。
     */
    private fun pickStream(json: JSONObject, labels: List<String>): JSONObject? {
        val data = json.optJSONObject("req_0")?.optJSONObject("data") ?: return null
        val infos = data.optJSONArray("midurlinfo") ?: return null
        val sips = mutableListOf<String>()
        val sipArray = data.optJSONArray("sip")
        if (sipArray != null) {
            for (i in 0 until sipArray.length()) {
                val v = sipArray.optString(i)
                if (v.isNotEmpty() && v !in sips) sips.add(v)
            }
        }
        if (sips.isEmpty()) sips.add("https://ws.stream.qqmusic.qq.com/")
        val sip = sips[0]
        var sawPreview = false
        for (i in 0 until infos.length()) {
            val info = infos.optJSONObject(i) ?: continue
            val purl = info.optString("purl")
            if (purl.isEmpty()) continue
            val filename = info.optString("filename")
            if (filename.startsWith("RS02") || purl.contains("/RS02")) {
                sawPreview = true
                continue
            }
            val label = labels.getOrElse(i) { "标准音质" }
            // 同一 purl 在不同 sip host 上可用性不一（实测 aqqmusic 404），
            // 其余 host 作为备选地址，播放失败时 JS 层依次重试。
            val altUrls = JSONArray()
            for (alt in sips.drop(1)) altUrls.put(alt + purl)
            return JSONObject().put(
                "data", JSONObject()
                    .put("url", sip + purl)
                    .put("altUrls", altUrls)
                    .put("quality", label)
                    .put("preview", false)
            )
        }
        if (sawPreview) {
            throw QqException(
                "QQ_PREVIEW_ONLY",
                "QQ 音乐仅返回试听片段：当前账号无该曲目完整播放权益"
            )
        }
        return null
    }

    /** 歌词：c.y.qq.com 明文 LRC（nobase64=1 实测可用，2026-12-18）。 */
    private fun lyric(context: Context, songmid: String): JSONObject {
        if (!songmid.matches(Regex("[A-Za-z0-9]+"))) {
            throw QqException("QQ_INVALID_ID", "QQ 音乐：缺少合法的 songmid")
        }
        val url = URL(
            "https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg" +
                "?songmid=$songmid&format=json&nobase64=1&g_tk=5381"
        )
        val conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 8_000
            readTimeout = 8_000
            setRequestProperty("Referer", "https://y.qq.com/")
            setRequestProperty("User-Agent", UA)
            setRequestProperty("Accept-Encoding", "identity")
            val cookieHeader = cookies(context).entries
                .joinToString("; ") { "${it.key}=${it.value}" }
            if (cookieHeader.isNotEmpty()) setRequestProperty("Cookie", cookieHeader)
        }
        try {
            val status = conn.responseCode
            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
            var text = stream?.bufferedReader(Charsets.UTF_8)?.use(BufferedReader::readText)
                .orEmpty()
            if (status !in 200..299) {
                throw QqException("QQ_HTTP", "QQ 音乐歌词接口返回 HTTP $status，请稍后重试")
            }
            // 偶发 JSONP 包装 MusicJsonCallback({...})
            val start = text.indexOf('{')
            val end = text.lastIndexOf('}')
            if (start >= 0 && end > start) text = text.substring(start, end + 1)
            val json = try {
                JSONObject(text)
            } catch (e: Exception) {
                throw QqException("QQ_BAD_RESPONSE", "QQ 音乐歌词接口返回异常（可能已变更）")
            }
            fun decodeMaybeBase64(raw: String): String {
                if (raw.isEmpty() || raw.contains('[')) return raw
                return try {
                    String(
                        android.util.Base64.decode(raw, android.util.Base64.DEFAULT),
                        Charsets.UTF_8
                    )
                } catch (e: Exception) { raw }
            }
            val lrc = decodeMaybeBase64(json.optString("lyric")).take(200_000)
            // 0.20：QQ 翻译字段 trans 未经公开样本核实；响应里有才透传，没有为空，
            // 不编造。200KB 上限同内置源规则。
            val trans = decodeMaybeBase64(json.optString("trans")).take(200_000)
            return JSONObject().put(
                "data",
                JSONObject().put("lrc", lrc).put("tlyric", trans)
            )
        } finally {
            conn.disconnect()
        }
    }

    private fun callMusicu(context: Context, payload: JSONObject): JSONObject {
        val encoded = URLEncoder.encode(payload.toString(), "UTF-8")
        val url = URL("https://u.y.qq.com/cgi-bin/musicu.fcg?format=json&data=$encoded")
        val conn = (url.openConnection() as HttpURLConnection).apply {
            requestMethod = "GET"
            connectTimeout = 10_000
            readTimeout = 10_000
            setRequestProperty("Referer", "https://y.qq.com/")
            setRequestProperty("User-Agent", UA)
            setRequestProperty("Content-Type", "application/json")
            val cookieHeader = cookies(context).entries
                .joinToString("; ") { "${it.key}=${it.value}" }
            if (cookieHeader.isNotEmpty()) setRequestProperty("Cookie", cookieHeader)
        }
        try {
            val status = conn.responseCode
            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use(BufferedReader::readText)
                .orEmpty()
            if (status !in 200..299) {
                throw QqException("QQ_HTTP", "QQ 音乐接口返回 HTTP $status，请稍后重试")
            }
            val json = try {
                JSONObject(text)
            } catch (e: Exception) {
                throw QqException("QQ_BAD_RESPONSE", "QQ 音乐接口返回异常（可能已变更），请稍后重试")
            }
            val req = json.optJSONObject("req_0")
            val code = when {
                req == null -> json.optInt("code", 0)
                req.has("code") && req.optInt("code", 0) != 0 -> req.optInt("code")
                else -> req.optJSONObject("data")?.optInt("code", 0) ?: 0
            }
            if (code == 2001) {
                throw QqException(
                    "QQ_AUTH_EXPIRED",
                    "QQ 音乐登录已过期：请到设置页重新登录"
                )
            }
            if (code != 0) {
                throw QqException("QQ_UPSTREAM", "QQ 音乐接口错误（code $code），请稍后重试")
            }
            return json
        } finally {
            conn.disconnect()
        }
    }
}
