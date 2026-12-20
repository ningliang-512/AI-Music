@file:OptIn(androidx.media3.common.util.UnstableApi::class)

package com.ning.sonic

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.util.Log
import androidx.media3.common.C
import androidx.media3.common.audio.AudioProcessor
import androidx.media3.common.audio.BaseAudioProcessor
import androidx.media3.common.util.UnstableApi
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs
import kotlin.math.log10
import kotlin.math.pow
import kotlin.math.tanh

/**
 * 0.28 响度均衡：Media3 自定义 AudioProcessor（用户处理器位于倍速
 * SonicAudioProcessor 之前，测量不受倍速影响；Media3 1.5.1 字节码核对）。
 *
 * 路线（GPT 方案 + Claude 审查 P0 修正）：
 * - 仅 PCM16 激活；关闭开关时 isActive=false，处理链直通（offload 不受影响）。
 * - 测量：400ms 块门限 RMS 近似响度（非认证 LUFS，如实标注「近似」）。
 * - 时间轴去重：按曲目内帧序号记录覆盖区间，循环/拖动/换源重播不重复计数。
 * - 缓存：覆盖率 >=80% 且时长 >=30s 才落 SQLite（与播放统计分库）；
 *   首次播放覆盖 >=25% 后用暂估值渐进补偿，不落缓存。
 * - 增益：G = clamp((目标 - 测得) * 强度系数, 下限, 上限)，逐帧平滑渐变，
 *   软膝限幅防爆音；与 userBase×fade 单写入点、系统 EQ 相互独立叠加。
 * - 实时线程：queueInput 内不分配内存（区间/块数组预分配），不阻塞。
 */
class LoudnessProcessor(context: Context) : BaseAudioProcessor() {

    private val store = TrackLoudnessStore(context.applicationContext)
    private val prefs = context.getSharedPreferences("sonic_loudness", Context.MODE_PRIVATE)

    @Volatile var enabled: Boolean = prefs.getBoolean("enabled", true)
        private set
    @Volatile var strength: String = prefs.getString("strength", "standard") ?: "standard"
        private set

    // 当前曲目（load 时由服务设置，音频线程读）
    @Volatile private var trackKey: String = ""
    @Volatile private var durationMs: Long = 0L
    @Volatile private var pendingBaseMs: Long = -1L // seek/load 后的帧序号基准
    @Volatile private var cachedLoudnessDb: Double = Double.NaN
    @Volatile private var liveLoudnessDb: Double = Double.NaN
    @Volatile var currentGainDb: Double = 0.0
        private set
    @Volatile var coverage: Double = 0.0
        private set
    @Volatile var underruns: Long = 0L
    @Volatile var processedFrames: Long = 0L
        private set
    @Volatile var processNanos: Long = 0L
        private set

    private var sampleRate = 0
    private var channels = 0
    private var frameIndex = 0L // 当前 buffer 起始帧（曲目内）
    private var gainLinear = 1.0
    private var savedForKey = ""

    // 覆盖区间（预分配，合并后最多 MAX_INTERVALS 段）
    private val ivStart = LongArray(MAX_INTERVALS)
    private val ivEnd = LongArray(MAX_INTERVALS)
    private var ivCount = 0
    private var coveredFrames = 0L

    // 400ms 块能量（预分配，最多 MAX_BLOCKS 块 ≈ 12 分钟）
    private val blockSumSq = DoubleArray(MAX_BLOCKS)
    private val blockFrames = LongArray(MAX_BLOCKS)
    private var peakLinear = 0.0

    fun setEnabled(on: Boolean): JSONObject {
        enabled = on
        prefs.edit().putBoolean("enabled", on).apply()
        if (!on) { currentGainDb = 0.0 }
        Log.i(TAG, "loudness enabled=$on strength=$strength")
        return stateJson()
    }

    fun setStrength(s: String): JSONObject {
        strength = if (s in STRENGTHS) s else "standard"
        prefs.edit().putString("strength", strength).apply()
        Log.i(TAG, "loudness strength=$strength")
        return stateJson()
    }

    /** load 新曲：换键、清测量、查缓存。换源后键不同，不复用原缓存。 */
    fun onTrack(key: String, durMs: Long, startMs: Long) {
        if (key == trackKey && durMs == durationMs) { pendingBaseMs = startMs; return }
        trackKey = key
        durationMs = durMs
        pendingBaseMs = startMs
        resetMeasurement()
        cachedLoudnessDb = if (key.isEmpty()) Double.NaN else store.get(key)
        if (!cachedLoudnessDb.isNaN()) peakLinear = store.getPeak(key)
        liveLoudnessDb = Double.NaN
        coverage = 0.0
        savedForKey = ""
        Log.i(TAG, "loudness track key=$key durMs=$durMs cached=$cachedLoudnessDb")
    }

    fun onSeek(positionMs: Long) { pendingBaseMs = positionMs }

    fun clearCache(): JSONObject {
        store.clearAll()
        cachedLoudnessDb = Double.NaN
        return stateJson()
    }

    fun stateJson(): JSONObject = JSONObject()
        .put("supported", true)
        .put("enabled", enabled)
        .put("strength", strength)
        .put("targetDb", TARGET_DB)
        .put("gainDb", Math.round(currentGainDb * 10) / 10.0)
        .put("measuredDb", measuredDb()?.let { Math.round(it * 10) / 10.0 } ?: JSONObject.NULL)
        .put("cached", !cachedLoudnessDb.isNaN())
        .put("coverage", Math.round(coverage * 1000) / 1000.0)
        .put("underruns", underruns)
        .put("cacheCount", store.count())

    private fun measuredDb(): Double? = when {
        !cachedLoudnessDb.isNaN() -> cachedLoudnessDb
        !liveLoudnessDb.isNaN() -> liveLoudnessDb
        else -> null
    }

    private fun resetMeasurement() {
        ivCount = 0
        coveredFrames = 0L
        peakLinear = 0.0
        blockSumSq.fill(0.0)
        blockFrames.fill(0L)
    }

    override fun onConfigure(input: AudioProcessor.AudioFormat): AudioProcessor.AudioFormat {
        sampleRate = input.sampleRate
        channels = input.channelCount
        return input
    }

    override fun isActive(): Boolean =
        super.isActive() && enabled && sampleRate > 0 &&
            inputAudioFormat.encoding == C.ENCODING_PCM_16BIT

    override fun onFlush() {
        // seek/切歌 discontinuity：帧基准由 pendingBaseMs 给出，覆盖区间保留（去重）
        if (pendingBaseMs >= 0 && sampleRate > 0) {
            frameIndex = pendingBaseMs * sampleRate / 1000L
            pendingBaseMs = -1L
        }
    }

    override fun onReset() {
        sampleRate = 0
        channels = 0
        gainLinear = 1.0
        currentGainDb = 0.0
    }

    override fun queueInput(input: ByteBuffer) {
        val t0 = System.nanoTime()
        if (pendingBaseMs >= 0 && sampleRate > 0) {
            frameIndex = pendingBaseMs * sampleRate / 1000L
            pendingBaseMs = -1L
        }
        val remaining = input.remaining()
        if (remaining == 0) return
        val out = replaceOutputBuffer(remaining)
        input.order(ByteOrder.nativeOrder())
        out.order(ByteOrder.nativeOrder())
        val frames = remaining / (2 * channels.coerceAtLeast(1))
        val targetGain = targetGainLinear()
        // 逐帧平滑：约 300ms 时间常数，避免切歌/暂估更新时增益跳变
        val coeff = if (sampleRate > 0) 1.0 - Math.exp(-1.0 / (0.3 * sampleRate)) else 1.0
        val blockLen = (sampleRate * 0.4).toLong().coerceAtLeast(1L)
        var f = 0
        while (f < frames) {
            val absFrame = frameIndex + f
            val uncovered = !isCovered(absFrame)
            gainLinear += (targetGain - gainLinear) * coeff
            var frameSumSq = 0.0
            for (ch in 0 until channels) {
                val s = input.short / 32768.0
                if (uncovered) {
                    frameSumSq += s * s
                    val a = abs(s)
                    if (a > peakLinear) peakLinear = a
                }
                var y = s * gainLinear
                // 软膝限幅：0.9 以上渐进压缩，峰值 < 0.99，防 EQ 叠加爆音
                val ay = abs(y)
                if (ay > 0.9) y = Math.signum(y) * (0.9 + 0.09 * tanh((ay - 0.9) / 0.09))
                out.putShort((y.coerceIn(-1.0, 1.0) * 32767.0).toInt().toShort())
            }
            if (uncovered && channels > 0) {
                val bi = (absFrame / blockLen).toInt()
                if (bi in 0 until MAX_BLOCKS) {
                    blockSumSq[bi] += frameSumSq / channels
                    blockFrames[bi]++
                }
            }
            f++
        }
        addCoverage(frameIndex, frameIndex + frames)
        frameIndex += frames
        processedFrames += frames
        out.flip()
        maybeUpdateEstimate()
        processNanos += System.nanoTime() - t0
    }

    private fun isCovered(frame: Long): Boolean {
        for (i in 0 until ivCount) {
            if (frame >= ivStart[i] && frame < ivEnd[i]) return true
            if (ivStart[i] > frame) break
        }
        return false
    }

    private fun addCoverage(start: Long, end: Long) {
        if (end <= start) return
        var s = start
        var e = end
        // 与已有区间合并（区间数小，线性扫描）
        var i = 0
        while (i < ivCount) {
            if (ivEnd[i] < s || ivStart[i] > e) { i++; continue }
            s = minOf(s, ivStart[i]); e = maxOf(e, ivEnd[i])
            // 删除第 i 段
            for (j in i until ivCount - 1) { ivStart[j] = ivStart[j + 1]; ivEnd[j] = ivEnd[j + 1] }
            ivCount--
        }
        if (ivCount >= MAX_INTERVALS) return // 极端碎片化时放弃新增，覆盖率偏保守
        var pos = ivCount
        while (pos > 0 && ivStart[pos - 1] > s) {
            ivStart[pos] = ivStart[pos - 1]; ivEnd[pos] = ivEnd[pos - 1]; pos--
        }
        ivStart[pos] = s; ivEnd[pos] = e; ivCount++
        var total = 0L
        for (k in 0 until ivCount) total += ivEnd[k] - ivStart[k]
        coveredFrames = total
    }

    /** 门限 RMS 近似响度：绝对门 -70dB，相对门 -10LU（BS.1770 两级门简化）。 */
    private fun gatedLoudnessDb(): Double {
        var sum = 0.0; var frames = 0L
        for (i in 0 until MAX_BLOCKS) {
            if (blockFrames[i] == 0L) continue
            val ms = blockSumSq[i] / blockFrames[i]
            if (ms <= 0) continue
            val db = 10 * log10(ms)
            if (db < -70.0) continue
            sum += blockSumSq[i]; frames += blockFrames[i]
        }
        if (frames == 0L) return Double.NaN
        val firstDb = 10 * log10(sum / frames)
        val relGate = firstDb - 10.0
        sum = 0.0; frames = 0L
        for (i in 0 until MAX_BLOCKS) {
            if (blockFrames[i] == 0L) continue
            val ms = blockSumSq[i] / blockFrames[i]
            if (ms <= 0) continue
            val db = 10 * log10(ms)
            if (db < -70.0 || db < relGate) continue
            sum += blockSumSq[i]; frames += blockFrames[i]
        }
        if (frames == 0L) return Double.NaN
        return 10 * log10(sum / frames) - 0.691
    }

    private fun maybeUpdateEstimate() {
        if (durationMs < 30_000L || sampleRate <= 0) return // 极短曲目不学习
        val totalFrames = durationMs * sampleRate / 1000L
        if (totalFrames <= 0) return
        coverage = (coveredFrames.toDouble() / totalFrames).coerceIn(0.0, 1.0)
        if (coverage < 0.25) return
        val est = gatedLoudnessDb()
        if (est.isNaN()) return
        liveLoudnessDb = est
        if (coverage >= 0.8 && trackKey.isNotEmpty() && savedForKey != trackKey) {
            savedForKey = trackKey
            cachedLoudnessDb = est
            store.put(trackKey, est, peakLinear)
            Log.i(TAG, "loudness learned key=$trackKey db=$est coverage=$coverage")
        }
    }

    private fun targetGainLinear(): Double {
        if (!enabled) { currentGainDb = 0.0; return 1.0 }
        val measured = measuredDb() ?: run { currentGainDb = 0.0; return 1.0 }
        val (scale, capUp, capDown) = when (strength) {
            "gentle" -> Triple(0.5, 3.0, -6.0)
            "strong" -> Triple(1.0, 9.0, -12.0)
            else -> Triple(0.75, 6.0, -9.0)
        }
        var g = ((TARGET_DB - measured) * scale).coerceIn(capDown, capUp)
        // 峰值保护：增益后峰值不超过 -1dBFS（软膝再兜底；EQ 在其后仍可能推高）
        if (peakLinear > 0.01) {
            val peakDb = 20 * log10(peakLinear)
            if (g > -1.0 - peakDb) g = maxOf(capDown, -1.0 - peakDb)
        }
        currentGainDb = g
        return 10.0.pow(g / 20.0)
    }

    companion object {
        private const val TAG = "Sonic"
        private const val TARGET_DB = -16.0
        private const val MAX_INTERVALS = 64
        private const val MAX_BLOCKS = 1800
        val STRENGTHS = setOf("gentle", "standard", "strong")
        const val ALGO_VERSION = 1
    }
}

/** 响度缓存：独立 SQLite（sonic_loudness.db），与播放统计分库，不进备份。 */
class TrackLoudnessStore(context: Context) :
    SQLiteOpenHelper(context, "sonic_loudness.db", null, 1) {

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            "CREATE TABLE track_loudness(" +
                "key TEXT PRIMARY KEY, loudness_db REAL NOT NULL, peak REAL NOT NULL," +
                "algo INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
        )
    }

    override fun onUpgrade(db: SQLiteDatabase, old: Int, new: Int) {
        db.execSQL("DROP TABLE IF EXISTS track_loudness")
        onCreate(db)
    }

    fun get(key: String): Double {
        return try {
            readableDatabase.query(
                "track_loudness", arrayOf("loudness_db", "algo"),
                "key=?", arrayOf(key), null, null, null
            ).use { c ->
                if (c.moveToFirst() && c.getInt(1) == LoudnessProcessor.ALGO_VERSION) {
                    c.getDouble(0)
                } else Double.NaN // 算法版本变化：旧缓存作废重学
            }
        } catch (e: Exception) { Double.NaN }
    }

    fun getPeak(key: String): Double = try {
        readableDatabase.query(
            "track_loudness", arrayOf("peak"), "key=?", arrayOf(key), null, null, null
        ).use { if (it.moveToFirst()) it.getDouble(0) else 0.0 }
    } catch (e: Exception) { 0.0 }

    fun put(key: String, db: Double, peak: Double) {
        try {
            writableDatabase.insertWithOnConflict(
                "track_loudness", null,
                ContentValues().apply {
                    put("key", key); put("loudness_db", db); put("peak", peak)
                    put("algo", LoudnessProcessor.ALGO_VERSION)
                    put("updated_at", System.currentTimeMillis())
                },
                SQLiteDatabase.CONFLICT_REPLACE
            )
        } catch (e: Exception) {
            Log.w("Sonic", "loudness store put failed: ${e.message}")
        }
    }

    fun count(): Int = try {
        readableDatabase.rawQuery("SELECT COUNT(*) FROM track_loudness", null)
            .use { if (it.moveToFirst()) it.getInt(0) else 0 }
    } catch (e: Exception) { 0 }

    fun clearAll() {
        try { writableDatabase.delete("track_loudness", null, null) } catch (e: Exception) { }
    }
}
