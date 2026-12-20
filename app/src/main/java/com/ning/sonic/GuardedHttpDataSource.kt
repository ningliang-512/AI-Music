package com.ning.sonic
import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import okhttp3.Call
import okhttp3.Request
import java.io.IOException
import java.io.InputStream
import java.net.URL
/** 0.38 播放流守卫 + 0.42 TOCTOU 根治：OkHttp + GuardedDns 连接固定
 * 已检查 IP，手动逐跳重定向，只拦私网不套白名单；allowPrivate 来自
 * 当前曲插件「允许局域网」；HTTPS 不降级，SNI/证书校验由 OkHttp 保。 */
@UnstableApi
class GuardedHttpDataSource(private val allowPrivate: () -> Boolean) :
    BaseDataSource(true), HttpDataSource {
    private val props = mutableMapOf<String, String>()
    private var call: Call? = null
    private var input: InputStream? = null
    private var opened = false
    private var code = -1
    private var headers: Map<String, List<String>> = emptyMap()
    private var uri: Uri? = null
    private var remaining = C.LENGTH_UNSET.toLong()
    override fun setRequestProperty(name: String, value: String) { props[name] = value }
    override fun clearRequestProperty(name: String) { props.remove(name) }
    override fun clearAllRequestProperties() { props.clear() }
    override fun getResponseCode() = code
    override fun getResponseHeaders() = headers
    override fun getUri() = uri
    override fun open(dataSpec: DataSpec): Long {
        transferInitializing(dataSpec)
        var url = URL(dataSpec.uri.toString()); var redirects = 0
        while (true) {
            if (url.protocol != "http" && url.protocol != "https")
                throw IOException("播放流被拦截：只允许 http/https")
            if (!url.userInfo.isNullOrEmpty())
                throw IOException("播放流被拦截：URL 不得携带账号密码")
            // IP 字面量不走 Dns，先拦；域名私网由 GuardedDns 连接时拦截并固定
            if (!allowPrivate()) try {
                PluginNetGuard.checkLiteralHost(url.host ?: "")
            } catch (e: PluginNetGuard.BlockedException) { throw IOException(e.message) }
            val req = Request.Builder().url(url)
                .header("User-Agent", "Mozilla/5.0 (Linux; Android) Aoi")
                .header("Accept-Encoding", "identity")
            for ((k, v) in props) req.header(k, v)
            for ((k, v) in dataSpec.httpRequestHeaders) req.header(k, v)
            if (dataSpec.position > 0 || dataSpec.length != C.LENGTH_UNSET.toLong()) {
                val end = if (dataSpec.length == C.LENGTH_UNSET.toLong()) ""
                    else (dataSpec.position + dataSpec.length - 1).toString()
                req.header("Range", "bytes=${dataSpec.position}-$end")
            }
            val c = PinnedHttp.client(allowPrivate, 10_000, 15_000)
                .newCall(req.build())
            call = c
            val resp = try { c.execute() } catch (e: IOException) {
                // GuardedDns 拦截信息原样上抛，其余保持原异常
                if (e.message?.contains("被拦截") == true) throw IOException(e.message)
                throw e
            }
            code = resp.code
            headers = resp.headers.toMultimap()
            uri = Uri.parse(url.toString())
            if (code in intArrayOf(301, 302, 303, 307, 308)) {
                val loc = resp.header("Location")
                resp.close()
                if (loc == null) throw IOException("播放流失败：重定向缺少 Location")
                if (redirects >= 5) throw IOException("播放流失败：重定向超过 5 次")
                val next = URL(url, loc)
                if (PluginNetGuard.isDowngrade(url, next))
                    throw IOException("播放流被拦截：https 降级到 http")
                call = null; redirects++; url = next; continue
            }
            if (code !in 200..299) { resp.close(); throw IOException("播放流失败：HTTP $code") }
            val stream = resp.body?.byteStream()
                ?: run { resp.close(); throw IOException("播放流失败：空响应") }
            if (code == 200 && dataSpec.position > 0) {
                var skipped = 0L
                while (skipped < dataSpec.position) {
                    val n = stream.skip(dataSpec.position - skipped)
                    if (n <= 0) { if (stream.read() < 0) break; skipped++ } else skipped += n
                }
            }
            input = stream
            val total = resp.body?.contentLength() ?: -1L
            remaining = when {
                dataSpec.length != C.LENGTH_UNSET.toLong() -> dataSpec.length
                total >= 0 && code == 206 -> total
                total >= 0 -> total - dataSpec.position
                else -> C.LENGTH_UNSET.toLong()
            }
            opened = true; transferStarted(dataSpec); return remaining
        }
    }
    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        if (remaining == 0L) return C.RESULT_END_OF_INPUT
        val toRead = if (remaining == C.LENGTH_UNSET.toLong()) length
            else minOf(length.toLong(), remaining).toInt()
        val n = input?.read(buffer, offset, toRead) ?: C.RESULT_END_OF_INPUT
        if (n > 0) {
            if (remaining != C.LENGTH_UNSET.toLong()) remaining -= n
            bytesTransferred(n)
        }
        return n
    }
    override fun close() {
        try { input?.close() } catch (_: Exception) {}
        input = null; call?.cancel(); call = null
        if (opened) { opened = false; transferEnded() }
    }
    class Factory(private val allowPrivate: () -> Boolean) : DataSource.Factory {
        override fun createDataSource(): DataSource = GuardedHttpDataSource(allowPrivate)
    }
}
