package com.ning.sonic

import android.content.Context
import android.net.Uri
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

/**
 * 酷我音乐音源（原生层，公开接口）：手机直连 search.kuwo.cn / antiserver.kuwo.cn。
 * 免登录即可搜索与播放（antiserver 返回直链 mp3）。
 *
 * 定位：兜底源 + 聚合搜索补充。当 QQ/网易云变灰（无权益/试听/下架）取流失败时，
 * 由 JS 侧既有的「多源自动切换」按同名同歌手在酷我找可播版本续播，
 * UI 明示已切换来源。只播放公开可播版本，不破解 DRM、不绕付费权益。
 *
 * 接口事实：
 *  - 搜索 search.kuwo.cn/r.s 返回单引号 repr 风格伪 JSON（非法），需 lenient 转换。
 *  - 取流 antiserver.kuwo.cn/anti.s?type=convert_url&rid=MUSIC_xxx&format=mp3
 *    返回纯文本直链（实测 HTTP 200 audio/mpeg）。
 *
 * 对 Web UI 暴露与 QQ/网易云源同形的 JSON：
 *   搜索 {data:{songs:[{id,title,artist,album,duration,artwork,fee}],total}}
 *   取流 {data:{url,quality,preview}}
 *   错误 {error:{code,message}}（HTTP 200，由 sdk.js 转 AppError 显示）
 */
object KuwoSource {

    private const val TAG = "SonicKuwo"
    const val SOURCE_ID = "kuwo"

    private const val SEARCH_HOST = "search.kuwo.cn"
    private const val STREAM_HOST = "antiserver.kuwo.cn"

    class KuwoException(val code: String, message: String) : Exception(message)

    fun statusJson(): JSONObject =
        JSONObject().put("loggedIn", false).put("account", "")

    fun errorJson(code: String, message: String): JSONObject =
        JSONObject().put("error", JSONObject().put("code", code).put("message", message))

    /** 路由 /api/kuwo/ 请求，返回 JSON 字符串。调用方在拦截线程执行，可同步联网。 */
    fun handle(context: Context, uri: Uri): String {
        return try {
            when (uri.path) {
                "/api/kuwo/search" -> search(
                    context,
                    uri.getQueryParameter("key")?.trim().orEmpty(),
                    uri.getQueryParameter("limit")?.toIntOrNull() ?: 20,
                    uri.getQueryParameter("page")?.toIntOrNull() ?: 1
                )
                "/api/kuwo/song/url" -> songUrl(
                    context,
                    uri.getQueryParameter("id")?.trim().orEmpty(),
                    uri.getQueryParameter("cap")?.toIntOrNull() ?: 0
                )
                "/api/kuwo/status" -> JSONObject().put("data", statusJson())
                else -> errorJson("KUWO_NOT_FOUND", "酷我：未知接口")
            }.toString()
        } catch (e: KuwoException) {
            errorJson(e.code, e.message ?: "酷我请求失败").toString()
        } catch (e: Exception) {
            Log.w(TAG, "kuwo request failed: ${e.javaClass.simpleName}")
            errorJson("KUWO_NETWORK", "酷我网络请求失败，请检查网络后重试").toString()
        }
    }

    private fun search(context: Context, key: String, limitRaw: Int, pageRaw: Int): JSONObject {
        if (key.isEmpty()) throw KuwoException("KUWO_INVALID_KEY", "酷我：缺少搜索关键词")
        val limit = limitRaw.coerceIn(1, 50)
        val page = pageRaw.coerceAtLeast(1)
        val query = linkedMapOf(
            "all" to key,
            "ft" to "music",
            "itemset" to "web_2013",
            "client" to "kt",
            "pn" to page.toString(),
            "rn" to limit.toString(),
            "rformat" to "json",
            "encoding" to "utf8"
        )
        val text = httpGetText(context, SEARCH_HOST, "/r.s", query, null)
        val json = try {
            JSONObject(reprToJson(text))
        } catch (e: Exception) {
            throw KuwoException("KUWO_BAD_RESPONSE", "酷我接口返回异常（可能已变更），请稍后重试")
        }
        val abslist = json.optJSONArray("abslist") ?: JSONArray()
        val songs = JSONArray()
        for (i in 0 until abslist.length()) {
            val s = abslist.optJSONObject(i) ?: continue
            val rid = s.optString("MUSICRID").ifEmpty { s.optString("DC_TARGETID") }
            if (!rid.startsWith("MUSIC_")) continue
            songs.put(
                JSONObject()
                    .put("id", rid)
                    .put("title", unescape(s.optString("NAME")).ifEmpty { "未知曲目" })
                    .put("artist", unescape(s.optString("ARTIST")).ifEmpty { "未知艺人" })
                    .put("album", unescape(s.optString("ALBUM")))
                    .put("duration", s.optInt("DURATION", 0).coerceAtLeast(0))
                    .put("artwork", artwork(s))
                    .put("fee", 0)
            )
        }
        val total = json.optInt("TOTAL", songs.length())
        return JSONObject().put("data", JSONObject().put("songs", songs).put("total", total))
    }

    private fun songUrl(context: Context, id: String, cap: Int = 0): JSONObject {
        if (!id.matches(Regex("MUSIC_[0-9]+"))) {
            throw KuwoException("KUWO_INVALID_ID", "酷我：缺少合法的歌曲 id")
        }
        // 0.16：cap>=1 一律低档（用户标准档起始 cap=1，降档重试 cap 更大时不能弹回 mp3）
        val format = if (cap >= 1) "aac" else "mp3"
        val query = linkedMapOf(
            "type" to "convert_url",
            "rid" to id,
            "format" to format
        )
        val text = httpGetText(context, STREAM_HOST, "/anti.s", query, null).trim()
        if (text.isEmpty() || !text.startsWith("http")) {
            throw KuwoException("KUWO_NO_STREAM", "酷我无可用播放地址，请稍后重试")
        }
        return JSONObject().put(
            "data", JSONObject()
                .put("url", text.replace("http://", "https://"))
                .put("quality", if (format == "mp3") "128k" else "96k")
                .put("preview", false)
        )
    }

    private fun artwork(s: JSONObject): String {
        for (key in arrayOf("web_albumpic_short", "ALBUMPIC", "ARTISTPIC")) {
            val v = s.optString(key)
            if (v.startsWith("http")) return v.replace("http://", "https://")
            if (key == "web_albumpic_short" && v.isNotEmpty() && !v.startsWith("M")) {
                return "https://artistpicserver.kuwo.cn/pic/" + v
            }
        }
        return ""
    }

    /** 还原酷我接口里残留的 \uXXXX 转义（如 & → \u0026）。 */
    private fun unescape(s: String): String =
        s.replace(Regex("\\\\u([0-9a-fA-F]{4})")) { m ->
            m.groupValues[1].toInt(16).toChar().toString()
        }

    private fun isHex(c: Char): Boolean = c in '0'..'9' || c in 'a'..'f' || c in 'A'..'F'

    /**
     * 把酷我 search 的单引号 repr 风格伪 JSON 转成合法 JSON。
     * 规则：字符串用单引号包裹；\\'→' \\\\→\\ \\n\\t\\r→控制符 \\uXXXX→unicode。
     * 单引号用 sq(39) 表示，避免字符字面量转义歧义。
     */
    private fun reprToJson(text: String): String {
        val out = StringBuilder()
        var i = 0
        val n = text.length
        val sq = 39.toChar()
        val bs = 92.toChar()
        var inStr = false
        while (i < n) {
            val c = text[i]
            if (!inStr) {
                if (c == sq) { out.append('"'); inStr = true; i++; continue }
                out.append(c); i++; continue
            }
            if (c == bs) {
                val nx = if (i + 1 < n) text[i + 1] else ' '
                when {
                    nx == sq -> { out.append(sq); i += 2; continue }
                    nx == bs -> {
                        if (i + 2 < n && text[i + 2] == 'u' &&
                            i + 6 < n && text.substring(i + 3, i + 7).all { isHex(it) }
                        ) {
                            out.append(text.substring(i + 3, i + 7).toInt(16).toChar()); i += 7; continue
                        }
                        out.append(bs); i += 2; continue
                    }
                    nx == 'n' -> { out.append('\n'); i += 2; continue }
                    nx == 't' -> { out.append('\t'); i += 2; continue }
                    nx == 'r' -> { out.append('\r'); i += 2; continue }
                    nx == 'u' && i + 6 <= n && text.substring(i + 2, i + 6).all { isHex(it) } -> {
                        out.append(text.substring(i + 2, i + 6).toInt(16).toChar()); i += 6; continue
                    }
                    else -> { out.append(nx); i += 2; continue }
                }
            }
            if (c == sq) { out.append('"'); inStr = false; i++; continue }
            out.append(c); i++
        }
        return out.toString()
    }

    private fun httpGetText(
        context: Context,
        host: String,
        path: String,
        params: Map<String, String>,
        body: String?
    ): String {
        val query = params.entries.joinToString("&") {
            "${URLEncoder.encode(it.key, "UTF-8")}=${URLEncoder.encode(it.value, "UTF-8")}"
        }
        val urlStr = "https://$host$path" + if (query.isNotEmpty()) "?$query" else ""
        val conn = (URL(urlStr).openConnection() as HttpURLConnection).apply {
            connectTimeout = 10_000
            readTimeout = 10_000
            requestMethod = "GET"
            setRequestProperty("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
            setRequestProperty("Referer", "https://kuwo.cn/")
            setRequestProperty("Accept-Encoding", "identity")
            if (body != null) {
                doOutput = true
                outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
        }
        return try {
            val status = conn.responseCode
            if (status !in 200..299) {
                throw KuwoException("KUWO_HTTP", "酷我接口返回 HTTP $status，请稍后重试")
            }
            val bytes = conn.inputStream.readBytes()
            String(bytes, Charsets.UTF_8)
        } catch (e: KuwoException) {
            throw e
        } catch (e: Exception) {
            throw KuwoException("KUWO_NETWORK", "酷我网络请求失败，请检查网络后重试")
        } finally {
            conn.disconnect()
        }
    }
}
