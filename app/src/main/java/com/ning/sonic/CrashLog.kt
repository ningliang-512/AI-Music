package com.ning.sonic
import android.content.Context
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
/** 0.39 本地崩溃捕获：只写本机文件，不上传；用户可在数据管理关闭/导出/清空。 */
object CrashLog {
    private const val PREF = "crash_log"
    private const val KEY_ENABLED = "enabled"
    private const val MAX_BYTES = 256 * 1024
    fun isEnabled(c: Context) =
        c.getSharedPreferences(PREF, Context.MODE_PRIVATE).getBoolean(KEY_ENABLED, true)
    fun setEnabled(c: Context, v: Boolean) {
        c.getSharedPreferences(PREF, Context.MODE_PRIVATE).edit()
            .putBoolean(KEY_ENABLED, v).apply()
    }
    private fun file(c: Context) = File(c.filesDir, "crash.log")
    fun install(c: Context) {
        val app = c.applicationContext
        val prev = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { thread, e ->
            try {
                if (isEnabled(app)) {
                    val sw = StringWriter(); e.printStackTrace(PrintWriter(sw))
                    val ts = SimpleDateFormat("yyyy-MM-dd HH:mm:ss", Locale.US).format(Date())
                    val entry = "[$ts] thread=${thread.name} v=${BuildConfig.VERSION_NAME}\n$sw\n"
                    val f = file(app)
                    val old = if (f.exists()) f.readText() else ""
                    val merged = (old + entry).takeLast(MAX_BYTES)
                    f.writeText(merged)
                }
            } catch (_: Exception) {}
            prev?.uncaughtException(thread, e)
        }
    }
    fun text(c: Context): String =
        try { file(c).takeIf { it.exists() }?.readText() ?: "" } catch (_: Exception) { "" }
    fun clear(c: Context) { try { file(c).delete() } catch (_: Exception) {} }
}
