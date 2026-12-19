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
import java.util.zip.GZIPInputStream

/**
 * 网易云音乐音源（原生层）：手机直连 music.163.com，不再依赖电脑
 * localhost:3000 的 NeteaseCloudMusicApi 代理（该项目仅作接口参考）。
 *
 * 未登录即可搜索与播放免费曲；登录后带 MUSIC_U Cookie 请求，
 * 音质按账号权益返回（请求最高档，实际档位以响应 br 为准降档展示）。
 * 仅试听片段（freeTrialInfo）时明确报错，不冒充完整曲。
 * 只播放账号自身权益内的内容，不做导出/解密/绕权益。
 *
 * 对 Web UI 暴露与 QQ 源同形的 JSON：
 *   搜索 {data:{songs:[{id,title,artist,album,duration,artwork,fee}],total}}
 *   取流 {data:{url,quality,preview}}  歌词 {data:{lrc}}
 *   错误 {error:{code,message}}（HTTP 200，由 sdk.js 转 AppError 显示）
 */
object NeteaseSource {

    private const val TAG = "SonicNetease"
    const val SOURCE_ID = "netease"

    private const val UA =
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
            "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"

    class NeteaseException(val code: String, message: String) : Exception(message)

    private fun cookies(context: Context): Map<String, String> =
        CredentialStore.cookies(context, SOURCE_ID)

    /** 是否已登录（有 MUSIC_U 票据）。不暴露票据本身。 */
    fun isLoggedIn(context: Context): Boolean =
        !cookies(context)["MUSIC_U"].isNullOrEmpty()

    /** 给 UI 的登录状态：只含是否登录，不含任何票据/账号标识。 */
    fun statusJson(context: Context): JSONObject =
        JSONObject().put("loggedIn", isLoggedIn(context)).put("account", "")

    fun errorJson(code: String, message: String): JSONObject =
        JSONObject().put("error", JSONObject().put("code", code).put("message", message))

    /** 路由 /api/netease/ 请求，返回 JSON 字符串。调用方在拦截线程执行，可同步联网。 */
    fun handle(context: Context, uri: Uri): String {
        return try {
            when (uri.path) {
                "/api/netease/search" -> search(
                    context,
                    uri.getQueryParameter("key")?.trim().orEmpty(),
                    uri.getQueryParameter("limit")?.toIntOrNull() ?: 20,
                    uri.getQueryParameter("page")?.toIntOrNull() ?: 1
                )
                "/api/netease/song/url" -> songUrl(
                    context,
                    uri.getQueryParameter("id")?.trim().orEmpty(),
                    uri.getQueryParameter("cap")?.toIntOrNull() ?: 0
                )
                "/api/netease/lyric" -> lyric(
                    context,
                    uri.getQueryParameter("id")?.trim().orEmpty()
                )
                "/api/netease/status" -> JSONObject().put("data", statusJson(context))
                else -> errorJson("NETEASE_NOT_FOUND", "网易云：未知接口")
            }.toString()
        } catch (e: NeteaseException) {
            errorJson(e.code, e.message ?: "网易云请求失败").toString()
        } catch (e: Exception) {
            Log.w(TAG, "netease request failed: ${e.javaClass.simpleName}")
            errorJson("NETEASE_NETWORK", "网易云网络请求失败，请检查网络后重试").toString()
        }
    }

    private fun search(context: Context, key: String, limitRaw: Int, pageRaw: Int): JSONObject {
        if (key.isEmpty()) throw NeteaseException("NETEASE_INVALID_KEY", "网易云：缺少搜索关键词")
        val limit = limitRaw.coerceIn(1, 50)
        val page = pageRaw.coerceAtLeast(1)
        val form = mapOf(
            "s" to key,
            "type" to "1",
            "offset" to ((page - 1) * limit).toString(),
            "total" to "true",
            "limit" to limit.toString()
        )
        val json = postForm(context, "https://music.163.com/api/cloudsearch/pc", form)
        checkCode(json)
        val result = json.optJSONObject("result")
        val list = result?.optJSONArray("songs") ?: JSONArray()
        val songs = JSONArray()
        for (i in 0 until list.length()) {
            val s = list.optJSONObject(i) ?: continue
            val artists = s.optJSONArray("ar")
            val artist = buildString {
                if (artists != null) {
                    for (j in 0 until artists.length()) {
                        val name = artists.optJSONObject(j)?.optString("name").orEmpty()
                        if (name.isNotEmpty()) {
                            if (isNotEmpty()) append('/')
                            append(name)
                        }
                    }
                }
            }.ifEmpty { "未知艺人" }
            val album = s.optJSONObject("al")
            songs.put(
                JSONObject()
                    .put("id", s.optLong("id").toString())
                    .put("title", s.optString("name").ifEmpty { "未知曲目" })
                    .put("artist", artist)
                    .put("album", album?.optString("name").orEmpty())
                    .put("duration", (s.optLong("dt", 0) / 1000).toInt())
                    .put("artwork", album?.optString("picUrl").orEmpty().replace("http://", "https://"))
                    .put("fee", s.optInt("fee", 0))
            )
        }
        val total = result?.optInt("songCount", songs.length()) ?: songs.length()
        return JSONObject().put(
            "data", JSONObject().put("songs", songs).put("total", total)
        )
    }

    private fun songUrl(context: Context, id: String, cap: Int = 0): JSONObject {
        if (!id.matches(Regex("[0-9]+"))) {
            throw NeteaseException("NETEASE_INVALID_ID", "网易云：缺少合法的歌曲 id")
        }
        // 请求最高档，实际返回档位按账号权益降档（响应 br 为准）。
        // cap>0 为播放失败后的降档重试：无损 -> 320k -> 128k。
        val brCap = listOf(999000, 320000, 128000)[cap.coerceIn(0, 2)]
        val url = "https://music.163.com/api/song/enhance/player/url" +
            "?id=$id&ids=[$id]&br=$brCap"
        val json = getJson(context, url)
        checkCode(json)
        val data = json.optJSONArray("data")?.optJSONObject(0)
            ?: throw NeteaseException("NETEASE_NO_STREAM", noStreamMessage(context))
        val streamUrl = data.optString("url")
        if (!data.isNull("freeTrialInfo") && data.optJSONObject("freeTrialInfo") != null) {
            throw NeteaseException(
                "NETEASE_PREVIEW_ONLY",
                "网易云仅返回试听片段：当前账号无该曲目完整播放权益" +
                    if (isLoggedIn(context)) "" else "，登录后可能可完整播放"
            )
        }
        if (streamUrl.isEmpty() || !streamUrl.startsWith("http")) {
            throw NeteaseException("NETEASE_NO_STREAM", noStreamMessage(context))
        }
        val br = data.optInt("br", 0)
        val quality = when {
            br >= 900_000 -> "无损"
            br >= 320_000 -> "320k"
            br >= 192_000 -> "192k"
            br >= 128_000 -> "128k"
            br > 0 -> "${br / 1000}k"
            else -> "标准音质"
        }
        val httpsUrl = streamUrl.replace("http://", "https://")
        // CDN host 变体备选（m704/m804 实测手机网络 403 时依次重试 m701/m801）
        val altUrls = JSONArray()
        val hostMatch = Regex("https://m(\\d)0\\d\\.music\\.126\\.net")
            .find(httpsUrl)
        if (hostMatch != null) {
            val alt = httpsUrl.replace(
                hostMatch.value, "https://m${hostMatch.groupValues[1]}01.music.126.net"
            )
            if (alt != httpsUrl) altUrls.put(alt)
        }
        return JSONObject().put(
            "data", JSONObject()
                .put("url", httpsUrl)
                .put("altUrls", altUrls)
                .put("quality", quality)
                .put("preview", false)
        )
    }

    private fun noStreamMessage(context: Context): String =
        if (isLoggedIn(context)) {
            "网易云无可用播放地址：该曲目可能需要会员权益、单独购买或已下架"
        } else {
            "网易云无可用播放地址：该曲目可能需要登录/会员权益，可到设置页登录后重试"
        }

    private fun lyric(context: Context, id: String): JSONObject {
        if (!id.matches(Regex("[0-9]+"))) {
            throw NeteaseException("NETEASE_INVALID_ID", "网易云：缺少合法的歌曲 id")
        }
        // 0.21 T0 探针：v1 接口同响应含 lrc/tlyric/yrc（逐字，公开样本无凭证可取，
        // 旧接口 klyric 恒空不用）；v1 失败或无 lrc 时回退旧接口。
        var json = try {
            getJson(
                context,
                "https://music.163.com/api/song/lyric/v1?id=$id" +
                    "&cp=false&lv=0&kv=0&tv=0&rv=0&yv=0&ytv=0&yrv=0"
            ).also { checkCode(it) }
        } catch (e: Exception) {
            null
        }
        if (json == null || json.optJSONObject("lrc")?.optString("lyric").isNullOrEmpty()) {
            json = getJson(
                context,
                "https://music.163.com/api/song/lyric?id=$id&lv=1&kv=1&tv=-1"
            )
            checkCode(json)
        }
        // 内置源歌词 200KB 上限（各轨封顶，超限截断不整段丢弃）
        val lrc = json.optJSONObject("lrc")?.optString("lyric").orEmpty().take(200_000)
        val tlyric = json.optJSONObject("tlyric")?.optString("lyric").orEmpty().take(200_000)
        val yrc = json.optJSONObject("yrc")?.optString("lyric").orEmpty().take(200_000)
        return JSONObject().put(
            "data",
            JSONObject().put("lrc", lrc).put("tlyric", tlyric).put("yrc", yrc)
        )
    }

    private fun checkCode(json: JSONObject) {
        val code = json.optInt("code", 200)
        when (code) {
            200 -> return
            301, 401, 403 -> throw NeteaseException(
                "NETEASE_AUTH_EXPIRED",
                "网易云登录已过期或无权限：请到设置页重新登录"
            )
            -460, 460 -> throw NeteaseException(
                "NETEASE_RISK",
                "网易云接口触发风控（网络环境异常），请稍后重试或切换网络"
            )
            else -> throw NeteaseException(
                "NETEASE_UPSTREAM",
                "网易云接口错误（code $code），请稍后重试"
            )
        }
    }

    private fun getJson(context: Context, url: String): JSONObject =
        request(context, url, null)

    private fun postForm(context: Context, url: String, form: Map<String, String>): JSONObject {
        val body = form.entries.joinToString("&") {
            "${URLEncoder.encode(it.key, "UTF-8")}=${URLEncoder.encode(it.value, "UTF-8")}"
        }
        return request(context, url, body)
    }

    private fun request(context: Context, url: String, formBody: String?): JSONObject {
        val conn = (URL(url).openConnection() as HttpURLConnection).apply {
            requestMethod = if (formBody != null) "POST" else "GET"
            connectTimeout = 10_000
            readTimeout = 10_000
            setRequestProperty("Referer", "https://music.163.com/")
            setRequestProperty("User-Agent", UA)
            setRequestProperty("Accept-Encoding", "identity")
            if (formBody != null) {
                setRequestProperty("Content-Type", "application/x-www-form-urlencoded")
            }
            val cookieHeader = cookies(context).entries
                .filter { it.key in setOf("MUSIC_U", "__csrf", "MUSIC_A", "os", "appver") }
                .joinToString("; ") { "${it.key}=${it.value}" }
            if (cookieHeader.isNotEmpty()) setRequestProperty("Cookie", cookieHeader)
        }
        try {
            if (formBody != null) {
                conn.doOutput = true
                conn.outputStream.use { it.write(formBody.toByteArray(Charsets.UTF_8)) }
            }
            val status = conn.responseCode
            var stream = if (status in 200..299) conn.inputStream else conn.errorStream
            if (stream != null && (conn.contentEncoding ?: "").contains("gzip", true)) {
                stream = GZIPInputStream(stream)
            }
            val text = stream?.bufferedReader(Charsets.UTF_8)?.use(BufferedReader::readText)
                .orEmpty()
            if (status !in 200..299) {
                throw NeteaseException("NETEASE_HTTP", "网易云接口返回 HTTP $status，请稍后重试")
            }
            return try {
                JSONObject(text)
            } catch (e: Exception) {
                throw NeteaseException("NETEASE_BAD_RESPONSE", "网易云接口返回异常（可能已变更），请稍后重试")
            }
        } finally {
            conn.disconnect()
        }
    }
}
