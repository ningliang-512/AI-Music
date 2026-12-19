package com.ning.sonic

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.net.HttpURLConnection
import java.net.URL
import java.security.MessageDigest

/**
 * 0.25 应用内检查更新：只认 ningliang-512/AI-Music 的正式 Release。
 * 手动重定向 + 域名白名单（实测链：api.github.com → github.com → release-assets.githubusercontent.com），
 * SHA256（Release asset digest）+ 包名/versionCode/签名三重校验后才调系统安装器，不静默安装。
 */
object UpdateManager {
    private const val API = "https://api.github.com/repos/ningliang-512/AI-Music/releases/latest"
    private const val RELEASES_PAGE = "https://github.com/ningliang-512/AI-Music/releases"
    private val HOSTS = setOf("api.github.com", "github.com", "release-assets.githubusercontent.com")
    private const val AUTO_INTERVAL_MS = 24L * 60 * 60 * 1000

    @Volatile var status = "idle" // idle/checking/latest/available/downloading/downloaded/error
    @Volatile var latestVersion = ""
    @Volatile var notes = ""
    @Volatile var htmlUrl = RELEASES_PAGE
    @Volatile var progress = 0
    @Volatile var error = ""
    private var apkUrl = ""
    private var apkDigest = ""
    private var apkSize = 0L
    @Volatile private var busy = false
    var listener: ((JSONObject) -> Unit)? = null

    fun stateJson(manual: Boolean = false): JSONObject = JSONObject()
        .put("status", status).put("version", latestVersion)
        .put("current", BuildConfig.VERSION_NAME).put("notes", notes)
        .put("htmlUrl", htmlUrl).put("progress", progress)
        .put("error", error).put("manual", manual)

    private fun emit(manual: Boolean = false) { listener?.invoke(stateJson(manual)) }
    private fun prefs(ctx: Context) = ctx.getSharedPreferences("sonic_update", Context.MODE_PRIVATE)

    fun compareVersion(a: String, b: String): Int {
        fun parts(s: String) = s.trim().removePrefix("v").substringBefore('-')
            .split('.').map { it.toIntOrNull() ?: 0 }
        val pa = parts(a); val pb = parts(b)
        for (i in 0 until maxOf(pa.size, pb.size)) {
            val d = (pa.getOrElse(i) { 0 }) - (pb.getOrElse(i) { 0 })
            if (d != 0) return d
        }
        return 0
    }

    private fun open(url: String, rangeFrom: Long = 0): HttpURLConnection {
        var current = url
        repeat(6) {
            val u = URL(current)
            require(u.protocol == "https" && u.host in HOSTS) { "更新地址域名不在白名单" }
            val c = u.openConnection() as HttpURLConnection
            c.instanceFollowRedirects = false
            c.connectTimeout = 10000; c.readTimeout = 30000
            c.setRequestProperty("User-Agent", "Sonic/${BuildConfig.VERSION_NAME} (update check)")
            c.setRequestProperty("Accept", "application/vnd.github+json")
            if (rangeFrom > 0) c.setRequestProperty("Range", "bytes=$rangeFrom-")
            val code = c.responseCode
            if (code in 301..308) {
                val loc = c.getHeaderField("Location") ?: throw Exception("重定向缺少地址")
                c.disconnect(); current = URL(u, loc).toString(); return@repeat
            }
            return c
        }
        throw Exception("重定向次数过多")
    }

    fun check(ctx: Context, manual: Boolean) {
        if (busy) return
        val p = prefs(ctx)
        if (!manual && System.currentTimeMillis() - p.getLong("lastCheck", 0) < AUTO_INTERVAL_MS) return
        busy = true; status = "checking"; error = ""; emit(manual)
        Thread {
            try {
                val c = open(API)
                val code = c.responseCode
                when {
                    code == 404 -> { status = "latest" } // 无正式 Release = 无更新
                    code == 403 || code == 429 -> throw Exception("GitHub 接口限流，稍后再试")
                    code !in 200..299 -> throw Exception("检查更新失败（HTTP $code）")
                    else -> {
                        val body = c.inputStream.bufferedReader().use { it.readText() }
                        val j = JSONObject(body)
                        if (j.optBoolean("draft") || j.optBoolean("prerelease")) {
                            status = "latest"
                        } else {
                            latestVersion = j.optString("tag_name").removePrefix("v")
                            notes = j.optString("body").take(2000)
                            val hu = j.optString("html_url")
                            htmlUrl = if (hu.startsWith("https://github.com/ningliang-512/AI-Music/releases/")) hu else RELEASES_PAGE
                            val assets = j.optJSONArray("assets")
                            var found = false
                            if (assets != null) for (i in 0 until assets.length()) {
                                val a = assets.optJSONObject(i) ?: continue
                                if (a.optString("name").endsWith(".apk")) {
                                    apkUrl = a.optString("browser_download_url")
                                    apkDigest = a.optString("digest").removePrefix("sha256:")
                                    apkSize = a.optLong("size"); found = true; break
                                }
                            }
                            val skipped = p.getString("skippedVersion", "")
                            status = if (found && compareVersion(latestVersion, BuildConfig.VERSION_NAME) > 0
                                && (manual || latestVersion != skipped)) "available" else "latest"
                        }
                    }
                }
                c.disconnect()
                p.edit().putLong("lastCheck", System.currentTimeMillis()).apply()
                cleanupOld(ctx)
            } catch (e: Exception) {
                status = "error"; error = e.message ?: "检查更新失败"
            } finally { busy = false; emit(manual) }
        }.start()
    }

    private fun updatesDir(ctx: Context) = File(ctx.filesDir, "updates").apply { mkdirs() }
    private fun apkFile(ctx: Context) = File(updatesDir(ctx), "Sonic-$latestVersion.apk")

    private fun cleanupOld(ctx: Context) {
        // 已装版本 >= 已下载包时清掉旧包，避免占空间/误装旧版
        updatesDir(ctx).listFiles()?.forEach { f ->
            val v = f.name.removePrefix("Sonic-").removeSuffix(".apk").removeSuffix(".part")
            if (compareVersion(v, BuildConfig.VERSION_NAME) <= 0) f.delete()
        }
    }

    fun skip(ctx: Context, version: String) {
        prefs(ctx).edit().putString("skippedVersion", version).apply()
        if (status == "available") status = "idle"
    }

    fun download(ctx: Context) {
        if (busy || apkUrl.isEmpty()) return
        busy = true; status = "downloading"; progress = 0; error = ""; emit(true)
        Thread {
            try {
                val part = File(updatesDir(ctx), "Sonic-$latestVersion.apk.part")
                var have = if (part.exists()) part.length() else 0L
                if (apkSize > 0 && have >= apkSize) { part.delete(); have = 0 }
                val c = open(apkUrl, have)
                val code = c.responseCode
                if (code == 416) { part.delete(); throw Exception("续传失效，请重试下载") }
                if (code !in 200..299) throw Exception("下载失败（HTTP $code）")
                val append = code == 206 && have > 0
                if (!append) have = 0
                val total = if (apkSize > 0) apkSize else have + c.contentLengthLong.coerceAtLeast(0)
                c.inputStream.use { input ->
                    FileOutputStream(part, append).use { out ->
                        val buf = ByteArray(64 * 1024); var done = have; var lastEmit = 0L
                        while (true) {
                            val n = input.read(buf); if (n < 0) break
                            out.write(buf, 0, n); done += n
                            if (total > 0) progress = (done * 100 / total).toInt().coerceIn(0, 100)
                            val now = System.currentTimeMillis()
                            if (now - lastEmit > 500) { lastEmit = now; emit(true) }
                        }
                    }
                }
                c.disconnect()
                if (apkDigest.isNotEmpty()) {
                    val md = MessageDigest.getInstance("SHA-256")
                    part.inputStream().use { s ->
                        val buf = ByteArray(64 * 1024)
                        while (true) { val n = s.read(buf); if (n < 0) break; md.update(buf, 0, n) }
                    }
                    val hex = md.digest().joinToString("") { "%02x".format(it) }
                    if (!hex.equals(apkDigest, true)) { part.delete(); throw Exception("安装包校验失败（SHA256 不一致），已删除") }
                }
                val dest = apkFile(ctx); dest.delete()
                if (!part.renameTo(dest)) throw Exception("保存安装包失败")
                verify(ctx, dest)
                progress = 100; status = "downloaded"
            } catch (e: Exception) {
                status = "error"; error = e.message ?: "下载失败"
            } finally { busy = false; emit(true) }
        }.start()
    }

    @Suppress("DEPRECATION")
    private fun certs(pm: PackageManager, archive: File?): List<String> {
        val flags = if (Build.VERSION.SDK_INT >= 28)
            PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES
        val info = if (archive != null) pm.getPackageArchiveInfo(archive.absolutePath, flags)
            else pm.getPackageInfo("com.ning.sonic", flags)
        info ?: return emptyList()
        val sigs = if (Build.VERSION.SDK_INT >= 28)
            info.signingInfo?.apkContentsSigners else info.signatures
        return sigs?.map {
            MessageDigest.getInstance("SHA-256").digest(it.toByteArray())
                .joinToString("") { b -> "%02x".format(b) }
        } ?: emptyList()
    }

    private fun verify(ctx: Context, apk: File) {
        val pm = ctx.packageManager
        val info = pm.getPackageArchiveInfo(apk.absolutePath, 0)
            ?: throw Exception("安装包无法解析")
        if (info.packageName != "com.ning.sonic") throw Exception("安装包包名不符，已拒绝")
        val code = if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()
        if (code <= BuildConfig.VERSION_CODE) throw Exception("安装包版本不高于当前版本，已拒绝")
        val mine = certs(pm, null); val theirs = certs(pm, apk)
        if (mine.isEmpty() || theirs.isEmpty() || mine.toSet() != theirs.toSet())
            throw Exception("安装包签名与当前版本不一致，已拒绝（避免卸载丢数据）")
    }

    fun install(activity: Activity): String {
        val apk = apkFile(activity)
        if (!apk.exists()) return "安装包不存在，请重新下载"
        try { verify(activity, apk) } catch (e: Exception) { return e.message ?: "校验失败" }
        if (Build.VERSION.SDK_INT >= 26 && !activity.packageManager.canRequestPackageInstalls()) {
            activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                Uri.parse("package:com.ning.sonic")))
            return "请先允许 Sonic 安装应用，返回后再点安装"
        }
        val uri = FileProvider.getUriForFile(activity, "com.ning.sonic.fileprovider", apk)
        activity.startActivity(Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, "application/vnd.android.package-archive")
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        })
        return ""
    }

    fun openRelease(activity: Activity) {
        activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(htmlUrl)))
    }
}
