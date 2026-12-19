package com.ning.sonic

import android.content.Context
import android.net.Uri
import android.util.Base64
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.zip.GZIPInputStream
import javax.net.ssl.HttpsURLConnection
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/**
 * 波点音乐音源（原生层，未登录版）：手机直连 bd-api.kuwo.cn（酷我系），
 * 不再依赖电脑 localhost:3200 的 bodian-api 代理（该项目仅作接口参考，
 * 本实现按协议事实自写，未复制其 AGPL 库代码）。
 *
 * 未登录即可搜索、播放免费曲、取歌词；付费曲由上游 checkRight 硬拦截
 * （status=3 仅试听 / audioUrl 20018 未解锁），明确报错不冒充完整曲。
 * 只播放账号自身权益内的内容，不做导出/解密/绕权益。
 *
 * 0.24 登录为扫码制（BodianLoginActivity 显示二维码，波点 App 扫码确认）：
 * uid/token/昵称走 CredentialStore Keystore AES-GCM，不进 JS/日志/备份；
 * 登录后请求带 uid/token（query+header），付费曲按账号权益取链，
 * 无权益仍硬拦截。deviceId 为本地随机生成的非凭证标识。
 *
 * 上游取链接口是 GET 带 JSON body（POST 实测 500），HttpURLConnection 与
 * OkHttp 均禁止 GET body，故用 SSLSocket 手写 HTTP/1.1（含主机名校验）。
 *
 * 对 Web UI 暴露与 QQ/网易云源同形的 JSON：
 *   搜索 {data:{songs:[{id,title,artist,album,duration,artwork,fee}],total}}
 *   取流 {data:{url,quality,preview}}  歌词 {data:{lrc}}
 *   错误 {error:{code,message}}（HTTP 200，由 sdk.js 转 AppError 显示）
 */
object BodianSource {

    private const val TAG = "SonicBodian"
    const val SOURCE_ID = "bodian"

    private const val API_HOST = "bd-api.kuwo.cn"
    private const val LYRIC_HOST = "mlyric.kuwo.cn"

    class BodianException(val code: String, message: String) : Exception(message)

    /** 登录会话（uid/token/昵称）；未登录返回 null。仅原生层使用，不回传 JS。 */
    private fun session(context: Context): Map<String, String>? {
        val map = CredentialStore.cookies(context, SOURCE_ID)
        val uid = map["uid"].orEmpty()
        val token = map["token"].orEmpty()
        if (!uid.matches(Regex("[1-9][0-9]{0,19}")) || token.isEmpty()) return null
        return map
    }

    fun isLoggedIn(context: Context): Boolean = session(context) != null

    /** 登录状态 JSON：{loggedIn, account(昵称)}，不含 uid/token。 */
    fun statusJson(context: Context): JSONObject {
        val sess = session(context)
        return JSONObject()
            .put("loggedIn", sess != null)
            .put("account", sess?.get("nickname").orEmpty())
    }

    /* ---------------- 扫码登录（0.24） ---------------- */

    /** 取扫码登录 key（匿名签名请求）。key 只在原生层流转，不进 JS/日志。 */
    fun createQrKey(context: Context): String {
        val json = signedRequest(
            context, "/api/ucenter/login/qrCode", linkedMapOf(), null, anonymous = true
        )
        checkCode(json)
        val key = json.optJSONObject("data")?.optString("qrCode").orEmpty()
        if (!key.matches(Regex("[A-Za-z0-9_-]{4,64}"))) {
            throw BodianException("BODIAN_BAD_RESPONSE", "波点二维码获取失败，请重试")
        }
        return key
    }

    /** 二维码内容 URL（波点 App 扫码识别的登录页）。 */
    fun qrContentUrl(key: String): String =
        "https://bodian-oia.kuwo.cn/bodian/download.html?pageName=login_pc&pt=3&id=" +
            URLEncoder.encode(key, "UTF-8")

    /** 轮询扫码状态：1 等待扫码 / 2 已失效 / 3 已确认。 */
    fun qrStatus(context: Context, key: String): Int {
        val json = signedRequest(
            context, "/api/ucenter/login/qrCodeStatus",
            linkedMapOf("qrCode" to key), null, anonymous = true
        )
        checkCode(json)
        return json.optJSONObject("data")?.optInt("status", -1) ?: -1
    }

    /**
     * 扫码确认后换取会话：POST /api/ucenter/users/login {authType:10, qrCode}。
     * 已扫码未确认时上游 code=11027，抛 BODIAN_QR_SCANNED 供登录页继续轮询。
     * 成功把 uid/token/昵称加密存 CredentialStore，返回昵称。
     */
    fun exchangeQrLogin(context: Context, key: String): String {
        val body = JSONObject().put("authType", 10).put("qrCode", key)
        val json = signedRequest(
            context, "/api/ucenter/users/login", linkedMapOf(), body,
            anonymous = true, method = "POST"
        )
        if (json.optInt("code", 200) == 11027) {
            throw BodianException("BODIAN_QR_SCANNED", "已扫码，等待在波点 App 内确认")
        }
        checkCode(json)
        val data = json.optJSONObject("data")
            ?: throw BodianException("BODIAN_BAD_RESPONSE", "波点登录返回异常，请重试")
        val user = data.optJSONObject("userInfo") ?: data.optJSONObject("user")
        // 身份一致性：各处 uid 必须相同且为正整数，矛盾则拒绝保存凭证
        val ids = listOf(
            data.opt("uid"), data.opt("id"), user?.opt("uid"), user?.opt("id")
        ).filterNotNull().map { it.toString() }
        val uid = ids.firstOrNull().orEmpty()
        if (!uid.matches(Regex("[1-9][0-9]{0,19}")) || ids.any { it != uid }) {
            throw BodianException("BODIAN_BAD_RESPONSE", "波点登录返回异常，请重试")
        }
        val token = data.optString("token").trim()
        if (token.isEmpty() || token.length > 4096) {
            throw BodianException("BODIAN_BAD_RESPONSE", "波点登录返回异常，请重试")
        }
        val nickname = user?.optString("nickname").orEmpty().take(64)
        CredentialStore.saveCookies(
            context, SOURCE_ID,
            mapOf("uid" to uid, "token" to token, "nickname" to nickname)
        )
        return nickname
    }

    fun errorJson(code: String, message: String): JSONObject =
        JSONObject().put("error", JSONObject().put("code", code).put("message", message))

    /** 路由 /api/bodian/ 请求，返回 JSON 字符串。调用方在拦截线程执行，可同步联网。 */
    fun handle(context: Context, uri: Uri): String {
        return try {
            when (uri.path) {
                "/api/bodian/search" -> search(
                    context,
                    uri.getQueryParameter("key")?.trim().orEmpty(),
                    uri.getQueryParameter("limit")?.toIntOrNull() ?: 20,
                    uri.getQueryParameter("page")?.toIntOrNull() ?: 1
                )
                "/api/bodian/song/url" -> songUrl(
                    context,
                    uri.getQueryParameter("id")?.trim().orEmpty(),
                    uri.getQueryParameter("cap")?.toIntOrNull() ?: 0
                )
                "/api/bodian/lyric" -> lyric(
                    context,
                    uri.getQueryParameter("id")?.trim().orEmpty()
                )
                "/api/bodian/status" -> JSONObject().put("data", statusJson(context))
                else -> errorJson("BODIAN_NOT_FOUND", "波点：未知接口")
            }.toString()
        } catch (e: BodianException) {
            errorJson(e.code, e.message ?: "波点请求失败").toString()
        } catch (e: Exception) {
            Log.w(TAG, "bodian request failed: ${e.javaClass.simpleName}")
            errorJson("BODIAN_NETWORK", "波点网络请求失败，请检查网络后重试").toString()
        }
    }

    private fun search(context: Context, key: String, limitRaw: Int, pageRaw: Int): JSONObject {
        if (key.isEmpty()) throw BodianException("BODIAN_INVALID_KEY", "波点：缺少搜索关键词")
        val limit = limitRaw.coerceIn(1, 50)
        val page = pageRaw.coerceAtLeast(1)
        val sess = session(context)
        val params = linkedMapOf(
            "keyword" to key,
            "correct" to "1",
            "pn" to (page - 1).toString(),
            "rn" to limit.toString(),
            "uid" to (sess?.get("uid") ?: "-1"),
            "token" to (sess?.get("token") ?: "")
        )
        val json = requestJson(context, API_HOST, "/api/search/music/list", params, null)
        checkCode(json)
        val data = json.optJSONObject("data")
        val list = data?.optJSONArray("resultList") ?: JSONArray()
        val songs = JSONArray()
        for (i in 0 until list.length()) {
            val s = list.optJSONObject(i) ?: continue
            val id = s.optLong("id", 0)
            if (id <= 0) continue
            val fee = s.optJSONObject("payInfo")
                ?.optJSONObject("feeType")?.optString("song")?.toIntOrNull() ?: 0
            songs.put(
                JSONObject()
                    .put("id", id.toString())
                    .put("title", s.optString("name").ifEmpty { "未知曲目" })
                    .put("artist", s.optString("artist").ifEmpty { "未知艺人" })
                    .put("album", s.optString("album"))
                    .put("duration", s.optInt("duration", 0))
                    .put(
                        "artwork",
                        s.optString("albumPic120").ifEmpty { s.optString("albumPic") }
                            .replace("http://", "https://")
                    )
                    .put("fee", fee)
            )
        }
        val total = data?.optInt("total", songs.length()) ?: songs.length()
        return JSONObject().put(
            "data", JSONObject().put("songs", songs).put("total", total)
        )
    }

    private fun songUrl(context: Context, id: String, cap: Int = 0): JSONObject {
        if (!id.matches(Regex("[0-9]+"))) {
            throw BodianException("BODIAN_INVALID_ID", "波点：缺少合法的歌曲 id")
        }
        val checkBody = JSONObject().put("musicId", id.toLong()).put("freeSign", "")
        val check = signedRequest(
            context, "/api/play/music/v2/checkRight",
            linkedMapOf("musicId" to id, "freeSign" to ""), checkBody
        )
        checkCode(check)
        when (val status = check.optJSONObject("data")?.optInt("status", -1) ?: -1) {
            1 -> Unit
            3 -> throw BodianException(
                "BODIAN_PREVIEW_ONLY",
                if (isLoggedIn(context)) "波点仅返回试听片段：当前账号无该付费曲完整播放权益"
                else "波点仅返回试听片段：该曲目为付费曲，登录波点后按账号权益播放"
            )
            7 -> throw BodianException(
                "BODIAN_AUTH_REQUIRED",
                if (isLoggedIn(context)) "波点该曲目需会员权益，当前账号未开通"
                else "波点该曲目需登录/会员权益，可在「我的→账号与音源」扫码登录波点"
            )
            else -> throw BodianException(
                "BODIAN_NO_STREAM",
                "波点无可用播放地址（checkRight status=$status），该曲目可能已下架"
            )
        }
        val devId = deviceId(context)
        // 档位梯队（0.24）：FLAC 无损 / 320k / 192k / 128k，cap=跳过最高 cap 档。
        // 无权益请求 FLAC 时上游自动落 320k 不报错（匿名探针实测），实际档位按 bitrate 标注。
        val (format, br) = listOf(
            "flac" to "2000kflac", "mp3" to "320kmp3",
            "mp3" to "192kmp3", "mp3" to "128kmp3"
        )[cap.coerceIn(0, 3)]
        val body = JSONObject()
            .put("devId", devId)
            .put("musicId", id.toLong())
            .put("format", format)
            .put("br", br)
            .put("freeSign", "")
        val params = linkedMapOf(
            "devId" to devId,
            "musicId" to id,
            "format" to format,
            "br" to br,
            "freeSign" to ""
        )
        val json = signedRequest(context, "/api/play/music/v2/audioUrl", params, body)
        checkCode(json)
        val data = json.optJSONObject("data")
        val streamUrl = data?.optString("audioHttpsUrl").orEmpty()
            .ifEmpty { data?.optString("audioUrl").orEmpty() }
        if (streamUrl.isEmpty() || !streamUrl.startsWith("http")) {
            throw BodianException("BODIAN_NO_STREAM", "波点无可用播放地址，请稍后重试")
        }
        val bitrate = data?.optInt("bitrate", 0) ?: 0
        val quality = when {
            bitrate >= 900 -> "无损"
            bitrate >= 320 -> "320k"
            bitrate >= 192 -> "192k"
            bitrate >= 128 -> "128k"
            bitrate > 0 -> "${bitrate}k"
            else -> "320k"
        }
        return JSONObject().put(
            "data", JSONObject()
                .put("url", streamUrl.replace("http://", "https://"))
                .put("quality", quality)
                .put("preview", false)
        )
    }

    private fun lyric(context: Context, id: String): JSONObject {
        if (!id.matches(Regex("[0-9]+"))) {
            throw BodianException("BODIAN_INVALID_ID", "波点：缺少合法的歌曲 id")
        }
        val q = "type=lyric&req=2&lrcx=1&rid=$id&songname=&artist=&corp=kuwo&fromchannel=bodian"
        val sess = session(context)
        val params = linkedMapOf(
            "f" to "bodian",
            "q" to Base64.encodeToString(q.toByteArray(Charsets.UTF_8), Base64.NO_WRAP),
            "uid" to (sess?.get("uid") ?: "-1"),
            "token" to (sess?.get("token") ?: "")
        )
        val json = requestJson(context, LYRIC_HOST, "/mobi.s", params, null)
        val content = json.optJSONObject("data")?.optString("content").orEmpty()
        if (content.isEmpty()) {
            return JSONObject().put("data", JSONObject().put("lrc", ""))
        }
        val decoded = try {
            String(Base64.decode(content, Base64.DEFAULT), Charsets.UTF_8)
        } catch (e: Exception) {
            ""
        }
        val lrc = decoded.replace(Regex("<[^>]*>"), "").take(200_000) // 0.20 内置源 200KB 上限
        // 0.21 T0 探针：lrcx 原文尖括号内是逐字标记 <a,b>，保留原文供逐字解析
        val wordLrc = decoded.take(200_000)
        return JSONObject().put(
            "data", JSONObject().put("lrc", lrc).put("wordLrc", wordLrc)
        )
    }

    private fun checkCode(json: JSONObject) {
        when (val code = json.optInt("code", 200)) {
            200 -> return
            407 -> throw BodianException(
                "BODIAN_REGION",
                "波点地区限制：当前网络出口不在中国大陆（检查 VPN/代理路由）"
            )
            11012 -> throw BodianException(
                "BODIAN_AUTH_REQUIRED",
                "波点登录状态已失效，请在「我的→账号与音源」重新扫码登录"
            )
            20018 -> throw BodianException(
                "BODIAN_PREVIEW_ONLY",
                "波点付费曲未解锁：当前账号无完整播放权益"
            )
            else -> throw BodianException(
                "BODIAN_UPSTREAM",
                "波点接口错误（code $code），请稍后重试"
            )
        }
    }

    private fun signedRequest(
        context: Context,
        path: String,
        params: LinkedHashMap<String, String>,
        body: JSONObject?,
        anonymous: Boolean = false,
        method: String = "GET"
    ): JSONObject {
        val sess = if (anonymous) null else session(context)
        val all = LinkedHashMap(params)
        all["uid"] = sess?.get("uid") ?: "-1"
        all["token"] = sess?.get("token") ?: ""
        all["timestamp"] = System.currentTimeMillis().toString()
        val bodyText = body?.toString() ?: ""
        all["sign"] = sign(path, all, bodyText)
        return requestJson(
            context, API_HOST, path, all, bodyText.ifEmpty { null },
            anonymous = anonymous, method = method
        )
    }

    /**
     * sign = md5("kuwotest" + query 中 ASCII 字母数字排序拼接
     *            + (有 body 时 md5(body + "kuwotest")) + path)
     */
    private fun sign(path: String, params: Map<String, String>, body: String): String {
        val query = params.entries.joinToString("&") {
            "${URLEncoder.encode(it.key, "UTF-8")}=${URLEncoder.encode(it.value, "UTF-8")}"
        }
        val seed = StringBuilder("kuwotest")
        query.filter { it.isLetterOrDigit() && it.code < 128 }
            .toCharArray().sorted().forEach { seed.append(it) }
        if (body.isNotEmpty()) seed.append(md5(body + "kuwotest"))
        return md5(seed.toString() + path)
    }

    private fun md5(text: String): String =
        MessageDigest.getInstance("MD5").digest(text.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }

    private fun deviceId(context: Context): String {
        val prefs = context.getSharedPreferences("sonic_bodian", Context.MODE_PRIVATE)
        prefs.getString("devid", null)?.takeIf { it.length == 32 }?.let { return it }
        val bytes = ByteArray(16).also { SecureRandom().nextBytes(it) }
        val id = bytes.joinToString("") { "%02x".format(it) }
        prefs.edit().putString("devid", id).apply()
        return id
    }

    private fun requestJson(
        context: Context,
        host: String,
        path: String,
        params: Map<String, String>,
        bodyText: String?,
        anonymous: Boolean = false,
        method: String = "GET"
    ): JSONObject {
        val query = params.entries.joinToString("&") {
            "${URLEncoder.encode(it.key, "UTF-8")}=${URLEncoder.encode(it.value, "UTF-8")}"
        }
        val devId = deviceId(context)
        val headers = linkedMapOf(
            "User-Agent" to "Dart/3.3 (dart:io)",
            "plat" to "win",
            "channel" to "W1",
            "ver" to "1.1.7",
            "svrver" to "13",
            "api-ver" to "application/json",
            "brand" to "Windows",
            "net" to "wifi",
            "devid" to devId,
            "qimei36" to devId,
            "Content-Type" to "application/json",
            "Accept-Encoding" to "identity"
        )
        // 登录后 uid/token 同时走 header（上游桌面协议）；匿名登录请求不带
        if (!anonymous) session(context)?.let { sess ->
            headers["uid"] = sess.getValue("uid")
            headers["token"] = sess.getValue("token")
        }
        val (status, text) = httpsGet(host, "$path?$query", headers, bodyText, method)
        if (status !in 200..299) {
            throw BodianException("BODIAN_HTTP", "波点接口返回 HTTP $status，请稍后重试")
        }
        return try {
            JSONObject(text)
        } catch (e: Exception) {
            throw BodianException("BODIAN_BAD_RESPONSE", "波点接口返回异常（可能已变更），请稍后重试")
        }
    }

    /**
     * 手写 HTTPS GET（可带 body）：SSLSocket + 主机名校验 + Connection: close，
     * 处理 chunked 与 gzip，响应上限 2MB。
     */
    private fun httpsGet(
        host: String,
        pathAndQuery: String,
        headers: Map<String, String>,
        bodyText: String?,
        method: String = "GET"
    ): Pair<Int, String> {
        val factory = SSLSocketFactory.getDefault() as SSLSocketFactory
        (factory.createSocket(host, 443) as SSLSocket).use { socket ->
            socket.soTimeout = 10_000
            socket.startHandshake()
            val verifier = HttpsURLConnection.getDefaultHostnameVerifier()
            if (!verifier.verify(host, socket.session)) {
                throw BodianException("BODIAN_TLS", "波点 TLS 主机名校验失败")
            }
            val bodyBytes = bodyText?.toByteArray(Charsets.UTF_8)
            val request = StringBuilder()
                .append(method).append(" ").append(pathAndQuery).append(" HTTP/1.1\r\n")
                .append("Host: ").append(host).append("\r\n")
            headers.forEach { (k, v) -> request.append(k).append(": ").append(v).append("\r\n") }
            if (bodyBytes != null) {
                request.append("Content-Length: ").append(bodyBytes.size).append("\r\n")
            }
            request.append("Connection: close\r\n\r\n")
            val out = socket.outputStream
            out.write(request.toString().toByteArray(Charsets.UTF_8))
            if (bodyBytes != null) out.write(bodyBytes)
            out.flush()

            val raw = ByteArrayOutputStream()
            val buffer = ByteArray(8192)
            val input = socket.inputStream
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                raw.write(buffer, 0, n)
                if (raw.size() > 2 * 1024 * 1024) {
                    throw BodianException("BODIAN_BAD_RESPONSE", "波点接口响应过大")
                }
            }
            val bytes = raw.toByteArray()
            val headerEnd = indexOfHeaderEnd(bytes)
            if (headerEnd < 0) {
                throw BodianException("BODIAN_BAD_RESPONSE", "波点接口返回异常（可能已变更），请稍后重试")
            }
            val headerText = String(bytes, 0, headerEnd, Charsets.UTF_8)
            val status = headerText.lineSequence().firstOrNull()
                ?.split(" ")?.getOrNull(1)?.toIntOrNull() ?: 0
            var body = bytes.copyOfRange(headerEnd + 4, bytes.size)
            if (headerText.contains("transfer-encoding: chunked", ignoreCase = true)) {
                body = decodeChunked(body)
            }
            if (headerText.contains("content-encoding: gzip", ignoreCase = true)) {
                body = GZIPInputStream(body.inputStream()).readBytes()
            }
            return status to String(body, Charsets.UTF_8)
        }
    }

    private fun indexOfHeaderEnd(bytes: ByteArray): Int {
        for (i in 0 until bytes.size - 3) {
            if (bytes[i] == '\r'.code.toByte() && bytes[i + 1] == '\n'.code.toByte() &&
                bytes[i + 2] == '\r'.code.toByte() && bytes[i + 3] == '\n'.code.toByte()
            ) return i
        }
        return -1
    }

    private fun decodeChunked(bytes: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        var pos = 0
        while (pos < bytes.size) {
            var lineEnd = pos
            while (lineEnd < bytes.size - 1 &&
                !(bytes[lineEnd] == '\r'.code.toByte() && bytes[lineEnd + 1] == '\n'.code.toByte())
            ) lineEnd++
            if (lineEnd >= bytes.size - 1) break
            val size = String(bytes, pos, lineEnd - pos, Charsets.UTF_8)
                .trim().substringBefore(';').toIntOrNull(16) ?: break
            if (size <= 0) break
            val start = lineEnd + 2
            val end = minOf(start + size, bytes.size)
            out.write(bytes, start, end - start)
            pos = end + 2
        }
        return out.toByteArray()
    }
}
