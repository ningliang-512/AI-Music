package com.ning.sonic

import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import android.view.Gravity
import android.view.WindowInsets
import android.widget.Button
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import java.util.concurrent.Executors

/**
 * 波点音乐扫码登录（0.24）。原生页显示二维码，用波点音乐 App 扫码确认；
 * 本机无法自扫，提供「保存二维码到相册」（波点 App 相册扫码，如其支持）
 * 与「用波点 App 打开」两个同机备选，另一台设备扫码最稳。
 *
 * 轮询 qrCodeStatus（2s）：1 等待 / 2 失效自动刷新 / 3 确认后换会话；
 * 换会话遇 11027（已扫未确认）继续等。uid/token 只落 CredentialStore
 * Keystore 加密，不进 JS、不写日志。二维码 5 分钟过期自动刷新。
 */
class BodianLoginActivity : Activity() {

    private lateinit var qrView: ImageView
    private lateinit var statusView: TextView
    private val handler = Handler(Looper.getMainLooper())
    private val executor = Executors.newSingleThreadExecutor()
    private var qrKey: String? = null
    private var qrBitmap: Bitmap? = null
    private var expiresAtMs = 0L
    private var done = false
    private var generation = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val dp = resources.displayMetrics.density
        fun dpv(v: Int) = (v * dp).toInt()

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dpv(24), dpv(16), dpv(24), dpv(24))
        }
        root.setOnApplyWindowInsetsListener { view, insets ->
            val top = if (Build.VERSION.SDK_INT >= 30) {
                insets.getInsets(WindowInsets.Type.statusBars()).top
            } else {
                @Suppress("DEPRECATION") insets.systemWindowInsetTop
            }
            view.setPadding(dpv(24), top + dpv(16), dpv(24), dpv(24))
            insets
        }

        root.addView(TextView(this).apply {
            text = "波点音乐扫码登录"
            textSize = 20f
            gravity = Gravity.CENTER
        })
        root.addView(TextView(this).apply {
            text = "用波点音乐 App 扫码确认，登录后按账号权益播放付费曲。\n" +
                "本机无法自扫：可用另一台设备扫，或保存二维码后在波点 App 内从相册扫码。"
            textSize = 13f
            gravity = Gravity.CENTER
            setPadding(0, dpv(8), 0, dpv(16))
        })

        qrView = ImageView(this).apply {
            layoutParams = LinearLayout.LayoutParams(dpv(260), dpv(260))
            setBackgroundColor(Color.WHITE)
            contentDescription = "波点登录二维码"
        }
        root.addView(qrView)

        statusView = TextView(this).apply {
            text = "正在获取二维码…"
            textSize = 14f
            gravity = Gravity.CENTER
            setPadding(0, dpv(14), 0, dpv(6))
        }
        root.addView(statusView)

        fun actionBtn(label: String, onClick: () -> Unit) = Button(this).apply {
            text = label
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { topMargin = dpv(8) }
            setOnClickListener { onClick() }
        }
        root.addView(actionBtn("保存二维码到相册") { saveQrToAlbum() })
        root.addView(actionBtn("用波点 App 打开登录链接") { openLoginLink() })
        root.addView(actionBtn("刷新二维码") { startQr() })
        root.addView(actionBtn("取消") { finish() })

        root.addView(TextView(this).apply {
            text = "登录凭证加密保存在本机（Android Keystore），不上传、不进浏览器存储。"
            textSize = 12f
            gravity = Gravity.CENTER
            setPadding(0, dpv(14), 0, 0)
        })

        setContentView(root)
        startQr()
    }

    override fun onDestroy() {
        done = true
        generation++
        handler.removeCallbacksAndMessages(null)
        executor.shutdownNow()
        super.onDestroy()
    }

    private fun setStatus(text: String) {
        handler.post { if (!done) statusView.text = text }
    }

    /** 取新二维码并开始轮询；旧轮询靠 generation 作废。 */
    private fun startQr() {
        val gen = ++generation
        qrKey = null
        setStatus("正在获取二维码…")
        executor.execute {
            try {
                val key = BodianSource.createQrKey(this)
                val bitmap = encodeQr(BodianSource.qrContentUrl(key), 720)
                handler.post {
                    if (done || gen != generation) return@post
                    qrKey = key
                    qrBitmap = bitmap
                    expiresAtMs = System.currentTimeMillis() + QR_TTL_MS
                    qrView.setImageBitmap(bitmap)
                    statusView.text = "等待扫码…（二维码 5 分钟内有效）"
                    poll(gen)
                }
            } catch (e: Exception) {
                if (gen == generation) {
                    setStatus("二维码获取失败：${e.message ?: "网络异常"}，点「刷新二维码」重试")
                }
            }
        }
    }

    private fun poll(gen: Int) {
        if (done || gen != generation) return
        val key = qrKey ?: return
        if (System.currentTimeMillis() > expiresAtMs) {
            setStatus("二维码已失效，正在刷新…")
            startQr()
            return
        }
        executor.execute {
            try {
                when (BodianSource.qrStatus(this, key)) {
                    1 -> handler.postDelayed({ poll(gen) }, POLL_MS)
                    2 -> handler.post {
                        if (!done && gen == generation) {
                            statusView.text = "二维码已失效，正在刷新…"
                            startQr()
                        }
                    }
                    3 -> exchange(gen, key)
                    else -> handler.postDelayed({ poll(gen) }, POLL_MS)
                }
            } catch (e: Exception) {
                // 轮询网络抖动不终止，稍后重试；失效由过期时间兜底
                if (gen == generation) handler.postDelayed({ poll(gen) }, POLL_MS * 2)
            }
        }
    }

    private fun exchange(gen: Int, key: String) {
        try {
            val nickname = BodianSource.exchangeQrLogin(this, key)
            handler.post {
                if (done || gen != generation) return@post
                done = true
                Toast.makeText(
                    this,
                    "波点登录成功${if (nickname.isNotEmpty()) "：$nickname" else ""}",
                    Toast.LENGTH_SHORT
                ).show()
                setResult(RESULT_OK)
                finish()
            }
        } catch (e: BodianSource.BodianException) {
            if (e.code == "BODIAN_QR_SCANNED") {
                setStatus("已扫码，请在波点 App 内确认登录…")
                handler.postDelayed({ poll(gen) }, POLL_MS)
            } else {
                setStatus("登录失败：${e.message}，点「刷新二维码」重试")
            }
        } catch (e: Exception) {
            setStatus("登录失败：网络异常，点「刷新二维码」重试")
        }
    }

    private fun encodeQr(content: String, size: Int): Bitmap {
        val hints = mapOf(EncodeHintType.MARGIN to 2, EncodeHintType.CHARACTER_SET to "UTF-8")
        val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, size, size, hints)
        val pixels = IntArray(size * size)
        for (y in 0 until size) {
            for (x in 0 until size) {
                pixels[y * size + x] = if (matrix[x, y]) Color.BLACK else Color.WHITE
            }
        }
        return Bitmap.createBitmap(pixels, size, size, Bitmap.Config.ARGB_8888)
    }

    /** 保存二维码 PNG 到相册 Pictures/Sonic，供波点 App 相册扫码（同机备选）。 */
    private fun saveQrToAlbum() {
        val bitmap = qrBitmap
        if (bitmap == null) {
            Toast.makeText(this, "二维码还没加载好", Toast.LENGTH_SHORT).show()
            return
        }
        executor.execute {
            try {
                val values = ContentValues().apply {
                    put(MediaStore.Images.Media.DISPLAY_NAME, "sonic-bodian-login-qr.png")
                    put(MediaStore.Images.Media.MIME_TYPE, "image/png")
                    if (Build.VERSION.SDK_INT >= 29) {
                        put(
                            MediaStore.Images.Media.RELATIVE_PATH,
                            Environment.DIRECTORY_PICTURES + "/Sonic"
                        )
                        put(MediaStore.Images.Media.IS_PENDING, 1)
                    }
                }
                val uri = contentResolver.insert(
                    MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values
                ) ?: throw IllegalStateException("insert failed")
                contentResolver.openOutputStream(uri)?.use { out ->
                    bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
                } ?: throw IllegalStateException("open failed")
                if (Build.VERSION.SDK_INT >= 29) {
                    values.clear()
                    values.put(MediaStore.Images.Media.IS_PENDING, 0)
                    contentResolver.update(uri, values, null, null)
                }
                handler.post {
                    Toast.makeText(
                        this, "已保存到相册 Pictures/Sonic，去波点 App 从相册扫码",
                        Toast.LENGTH_LONG
                    ).show()
                }
            } catch (e: Exception) {
                handler.post {
                    Toast.makeText(this, "保存失败，请改用另一台设备扫码", Toast.LENGTH_LONG).show()
                }
            }
        }
    }

    /** 同机备选：打开登录链接，可能唤起波点 App，也可能落到下载页，如实提示。 */
    private fun openLoginLink() {
        val key = qrKey
        if (key == null) {
            Toast.makeText(this, "二维码还没加载好", Toast.LENGTH_SHORT).show()
            return
        }
        try {
            startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(BodianSource.qrContentUrl(key))))
        } catch (e: Exception) {
            Toast.makeText(this, "无法打开链接，请改用扫码", Toast.LENGTH_SHORT).show()
        }
    }

    companion object {
        private const val QR_TTL_MS = 5 * 60 * 1000L
        private const val POLL_MS = 2000L
    }
}
