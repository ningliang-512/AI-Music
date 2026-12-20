package com.ning.sonic

import android.content.Context
import android.media.audiofx.Equalizer
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

/**
 * EQ 均衡器控制器（0.18.0）。由 PlaybackService 持有，Activity 销毁不释放；
 * 服务 onDestroy 时先释放 EQ 再释放播放器。
 *
 * 配置持久化（SharedPreferences "sonic_eq"）：enabled / preset 名 /
 * bands 数组 [{centerMilliHz, levelMb}]。恢复与预设套用都按「最接近中心
 * 频率」（对数距离）映射到设备实际频段，不假设设备是标准 5 段。
 * 预设为自存数值，不依赖系统 preset（各 OEM 命名/数值不一致）。
 *
 * 降级：创建失败 supported=false + error，播放不受影响；控制权丢失经
 * OnControlStatusChangeListener 记录，state 如实返回 hasControl。
 * EQ 操作只动 AudioEffect，绝不走 load()、不覆盖用户音量。
 */
class EqualizerController(context: Context) {

    private val store = DeviceEqProfileStore.get(context)
    // 0.26：UI 操作作用于 editing 套，实际下发 active 套；唯一写入者为 store
    private var enabled: Boolean get() = store.editing().enabled; set(v) { store.editing().enabled = v }
    private var preset: String get() = store.editing().preset; set(v) { store.editing().preset = v }
    private var savedBands: List<Band> get() = store.editing().bands; set(v) { store.editing().bands = v }
    private var basePreset: String get() = store.editing().basePreset; set(v) { store.editing().basePreset = v }
    private val customPresets: LinkedHashMap<String, List<Band>> get() = store.customPresets

    @Volatile private var eq: Equalizer? = null
    @Volatile private var sessionId: Int = 0
    @Volatile private var supported: Boolean = true
    @Volatile private var lastError: String = ""
    @Volatile private var hasControl: Boolean = false


    // 设备实际频段（attach 后填充）：中心频率 milliHz 列表 + 增益范围 mB
    @Volatile private var deviceCenters: List<Int> = emptyList()
    @Volatile private var rangeMinMb: Int = DEFAULT_RANGE_MIN_MB
    @Volatile private var rangeMaxMb: Int = DEFAULT_RANGE_MAX_MB

    data class Band(val centerMilliHz: Int, val levelMb: Int)

    /**
     * 挂到播放器的 audio session 上。session 未变且已有实例时无操作；
     * 变化时释放旧实例、按新 session 重建并重套配置（Session 变化重挂）。
     * sessionId<=0（无效）不创建，记录 error，等待有效 session。
     */
    @Synchronized
    fun attach(newSessionId: Int) {
        if (newSessionId <= 0) {
            lastError = "audio session 无效（$newSessionId）"
            Log.w(TAG, "eq attach skipped: invalid session $newSessionId")
            return
        }
        if (eq != null && sessionId == newSessionId) return
        releaseLocked()
        sessionId = newSessionId
        try {
            val created = Equalizer(0, newSessionId)
            eq = created
            supported = true
            lastError = ""
            hasControl = created.hasControl()
            created.setControlStatusListener { _, controlGranted ->
                hasControl = controlGranted
                Log.i(TAG, "eq control status changed: hasControl=$controlGranted")
            }
            val range = created.bandLevelRange
            if (range != null && range.size >= 2) {
                rangeMinMb = range[0].toInt()
                rangeMaxMb = range[1].toInt()
            }
            val count = created.numberOfBands.toInt()
            deviceCenters = (0 until count).map { created.getCenterFreq(it.toShort()) }
            Log.i(
                TAG,
                "eq attached session=$newSessionId bands=$count " +
                    "centersMilliHz=$deviceCenters rangeMb=[$rangeMinMb,$rangeMaxMb] " +
                    "hasControl=$hasControl enabled=$enabled preset=$preset"
            )
            applyConfigLocked()
        } catch (e: Exception) {
            // 不支持/创建失败降级：播放不受影响，UI 显示不支持
            eq = null
            supported = false
            hasControl = false
            lastError = "${e.javaClass.simpleName}: ${e.message ?: "创建失败"}"
            Log.e(TAG, "eq create failed session=$newSessionId: $lastError")
        }
    }

    /** 播放器 audio session 变化回调（AnalyticsListener）。 */
    fun onSessionChanged(newSessionId: Int) {
        Log.i(TAG, "eq session changed: $sessionId -> $newSessionId")
        attach(newSessionId)
    }

    @Synchronized
    fun release() {
        releaseLocked()
        sessionId = 0
    }

    private fun releaseLocked() {
        try {
            eq?.release()
        } catch (e: Exception) {
            Log.w(TAG, "eq release failed: ${e.message}")
        }
        eq = null
        hasControl = false
    }

    /** 把当前配置（enabled + 各频段增益）套到设备实例上。 */
    private fun applyConfigLocked() {
        val e = eq ?: return
        try {
            val levels = mappedLevels(store.active().bands)
            levels.forEachIndexed { index, levelMb ->
                e.setBandLevel(index.toShort(), clampMb(levelMb).toShort())
            }
            e.enabled = store.active().enabled
            hasControl = e.hasControl()
        } catch (ex: Exception) {
            lastError = "${ex.javaClass.simpleName}: ${ex.message ?: "套用失败"}"
            Log.e(TAG, "eq apply failed: $lastError")
        }
    }

    /**
     * savedBands 按最接近中心频率映射到设备频段，返回与 deviceCenters
     * 等长的增益列表（mB，已 clamp）。设备频段未知时返回空。
     */
    private fun mappedLevels(source: List<Band> = savedBands): List<Int> {
        if (deviceCenters.isEmpty()) return emptyList()
        if (source.isEmpty()) return deviceCenters.map { 0 }
        return deviceCenters.map { center ->
            val nearest = source.minByOrNull { logDistance(it.centerMilliHz, center) }
            clampMb(nearest?.levelMb ?: 0)
        }
    }

    private fun clampMb(levelMb: Int): Int = levelMb.coerceIn(rangeMinMb, rangeMaxMb)

    @Synchronized
    fun setEnabled(on: Boolean): JSONObject {
        enabled = on
        persistLocked()
        applyConfigLocked()
        Log.i(TAG, "eq enabled=$on hasControl=$hasControl")
        return stateJsonLocked()
    }

    /** 手动滑杆：校验索引、clamp 增益、preset 变「自定义」、实时下发。 */
    @Synchronized
    fun setBand(index: Int, levelMb: Int): JSONObject {
        if (index !in deviceCenters.indices) {
            lastError = "频段索引越界（$index）"
            Log.w(TAG, "eq setBand rejected: index=$index bands=${deviceCenters.size}")
            return stateJsonLocked()
        }
        val levels = mappedLevels().toMutableList()
        levels[index] = clampMb(levelMb)
        savedBands = deviceCenters.mapIndexed { i, center -> Band(center, levels[i]) }
        preset = PRESET_CUSTOM
        persistLocked()
        if (store.editingKey != store.activeKey) return stateJsonLocked()
        try {
            eq?.setBandLevel(index.toShort(), levels[index].toShort())
            eq?.let { hasControl = it.hasControl() }
        } catch (e: Exception) {
            lastError = "${e.javaClass.simpleName}: ${e.message ?: "设置失败"}"
            Log.e(TAG, "eq setBand failed: $lastError")
        }
        return stateJsonLocked()
    }

    /** 套用预设（内置或自定义，按中心频率就近映射），并开启 EQ（选预设即想听效果）。 */
    @Synchronized
    fun applyPreset(name: String): JSONObject {
        val def = PRESETS[name] ?: customPresets[name]
        if (def == null) {
            lastError = "未知预设（$name）"
            return stateJsonLocked()
        }
        preset = name
        basePreset = name
        enabled = true
        savedBands = if (deviceCenters.isNotEmpty()) {
            deviceCenters.map { center ->
                val nearest = def.minByOrNull { logDistance(it.centerMilliHz, center) }
                Band(center, clampMb(nearest?.levelMb ?: 0))
            }
        } else {
            // 设备频段未探明时先存预设原值，attach 后按中心频率映射
            def.map { Band(it.centerMilliHz, clampMb(it.levelMb)) }
        }
        persistLocked()
        applyConfigLocked()
        Log.i(TAG, "eq preset applied: $name enabled=$enabled")
        return stateJsonLocked()
    }

    /** 保存当前曲线为命名自定义预设（0.19）。重名覆盖同名自定义；内置名/「自定义」拒绝。 */
    @Synchronized
    fun saveCustomPreset(rawName: String): JSONObject {
        val name = rawName.trim()
        when {
            name.isEmpty() || name.codePointCount(0, name.length) > 20 -> lastError = "预设名需 1–20 字" // N3：按码点计，emoji 算 1 字
            name == PRESET_CUSTOM || PRESETS.containsKey(name) -> lastError = "不能与内置预设重名"
            !customPresets.containsKey(name) && customPresets.size >= MAX_CUSTOM -> lastError = "自定义预设已达上限（$MAX_CUSTOM）"
            else -> {
                val curve = if (savedBands.isNotEmpty()) savedBands
                    else deviceCenters.map { Band(it, 0) }
                if (curve.isEmpty()) {
                    lastError = "设备频段未探明，播放后重试"
                } else {
                    customPresets[name] = curve.map { Band(it.centerMilliHz, clampMb(it.levelMb)) }
                    preset = name
                    basePreset = name
                    lastError = ""
                    persistLocked()
                    Log.i(TAG, "eq custom preset saved: $name")
                }
            }
        }
        return stateJsonLocked()
    }

    @Synchronized
    fun renameCustomPreset(oldName: String, rawNew: String): JSONObject {
        val newName = rawNew.trim()
        val curve = customPresets[oldName]
        when {
            curve == null -> lastError = "自定义预设不存在（$oldName）"
            newName.isEmpty() || newName.codePointCount(0, newName.length) > 20 -> lastError = "预设名需 1–20 字" // N3
            newName == PRESET_CUSTOM || PRESETS.containsKey(newName) -> lastError = "不能与内置预设重名"
            newName != oldName && customPresets.containsKey(newName) -> lastError = "已有同名自定义预设"
            else -> {
                val rebuilt = LinkedHashMap<String, List<Band>>()
                customPresets.forEach { (k, v) -> rebuilt[if (k == oldName) newName else k] = v }
                store.customPresets = rebuilt
                if (preset == oldName) preset = newName
                if (basePreset == oldName) basePreset = newName
                lastError = ""
                persistLocked()
            }
        }
        return stateJsonLocked()
    }

    /** 删除自定义预设；删的是当前预设时曲线保留、名称变「自定义」。 */
    @Synchronized
    fun deleteCustomPreset(name: String): JSONObject {
        if (customPresets.remove(name) == null) {
            lastError = "自定义预设不存在（$name）"
        } else {
            if (preset == name) preset = PRESET_CUSTOM
            if (basePreset == name) basePreset = ""
            lastError = ""
            persistLocked()
        }
        return stateJsonLocked()
    }

    /**
     * 恢复当前预设初始值（0.19）：内置/自定义预设重套其存档曲线；
     * 「自定义」（未保存的微调）恢复为平直。不改开关状态、不动其他预设。
     */
    @Synchronized
    fun resetCurrentPreset(): JSONObject {
        val target = if (PRESETS.containsKey(preset) || customPresets.containsKey(preset)) preset else basePreset
        val def = PRESETS[target] ?: customPresets[target]
        if (def == null) {
            preset = PRESET_FLAT
            savedBands = deviceCenters.map { Band(it, 0) }
        } else {
            preset = target
            savedBands = if (deviceCenters.isNotEmpty()) {
                deviceCenters.map { center ->
                    val nearest = def.minByOrNull { logDistance(it.centerMilliHz, center) }
                    Band(center, clampMb(nearest?.levelMb ?: 0))
                }
            } else def.map { Band(it.centerMilliHz, clampMb(it.levelMb)) }
        }
        lastError = ""
        persistLocked()
        applyConfigLocked()
        return stateJsonLocked()
    }

    /** 恢复全部默认（0.19）：清自定义预设、关 EQ、回平直。调用方须二次确认。 */
    @Synchronized
    fun resetAll(): JSONObject {
        store.resetAllProfiles(); lastError = ""; applyConfigLocked()
        Log.i(TAG, "eq reset all profiles"); return stateJsonLocked()
    }
    /** 0.26 路由切换：只换参数不重建实例/session。 */
    @Synchronized fun onRouteChanged(key: String, label: String, confidence: String, unstable: Boolean) {
        store.setActive(key, label, confidence, unstable); applyConfigLocked()
        Log.i(TAG, "eq route -> $key ($confidence) preset=${store.active().preset}")
    }
    @Synchronized fun setEditingProfile(key: String): JSONObject { store.setEditing(key); return stateJsonLocked() }
    @Synchronized fun setActiveProfileManual(key: String): JSONObject {
        store.setActive(key, DeviceEqProfileStore.labelFor(key), "manual", false)
        store.setEditing(key); applyConfigLocked(); return stateJsonLocked()
    }

    @Synchronized fun exportJson(): JSONObject = store.exportJson()
    @Synchronized fun restoreJson(raw: JSONObject, merge: Boolean): JSONObject =
        if (store.restoreJson(raw, merge)) { applyConfigLocked(); JSONObject().put("ok", true).put("state", stateJsonLocked()) }
        else JSONObject().put("ok", false).put("error", "EQ 备份数据不合法")

    /** 原生实际状态（JS 只展示这个，不自算）。 */
    @Synchronized
    fun stateJson(): JSONObject = stateJsonLocked()

    private fun stateJsonLocked(): JSONObject {
        val e = eq
        // 频段增益优先读设备实际值，读不到回退配置映射值
        val levels = mappedLevels()
        val bands = JSONArray()
        deviceCenters.forEachIndexed { index, center ->
            val actual = if (store.editingKey != store.activeKey) null else try {
                e?.getBandLevel(index.toShort())?.toInt()
            } catch (ex: Exception) {
                null
            }
            bands.put(
                JSONObject()
                    .put("centerMilliHz", center)
                    .put("levelMb", actual ?: levels.getOrElse(index) { 0 })
            )
        }
        return JSONObject()
            .put("supported", supported)
            .put("attached", e != null)
            .put("enabled", enabled)
            .put("hasControl", try { e?.hasControl() ?: hasControl } catch (ex: Exception) { hasControl })
            .put("sessionId", sessionId)
            .put("preset", preset)
            .put("bands", bands)
            .put("rangeMb", JSONArray().put(rangeMinMb).put(rangeMaxMb))
            .put("presets", JSONArray(PRESETS.keys.toList()))
            .put("customPresets", JSONArray(customPresets.keys.toList()))
            .put("error", lastError)
            .put("activeKey", store.activeKey).put("editingKey", store.editingKey)
            .put("activeLabel", store.activeLabel).put("routeConfidence", store.routeConfidence)
            .put("identityUnstable", store.identityUnstable)
            .put("activePreset", store.active().preset).put("activeEnabled", store.active().enabled)
            .put("profiles", JSONArray().also { arr -> store.profiles.forEach { (k, pr) ->
                arr.put(JSONObject().put("key", k).put("label", pr.label.ifEmpty { DeviceEqProfileStore.labelFor(k) })
                    .put("preset", pr.preset).put("enabled", pr.enabled)
                    .put("active", k == store.activeKey).put("editing", k == store.editingKey)) } })
    }

    private fun persistLocked() = store.save()

    companion object {
        private const val TAG = "Sonic"
        private const val PREFS = "sonic_eq"
        private const val KEY_ENABLED = "enabled"
        private const val KEY_PRESET = "preset"
        private const val KEY_BANDS = "bands"
        private const val KEY_CUSTOM = "customPresets"
        private const val KEY_BASE = "basePreset"
        private const val MAX_CUSTOM = 20
        const val PRESET_FLAT = "平直"
        const val PRESET_CUSTOM = "自定义"
        // 设备范围未探明前的默认 clamp（Android 典型 ±15dB）
        private const val DEFAULT_RANGE_MIN_MB = -1500
        private const val DEFAULT_RANGE_MAX_MB = 1500

        /** 对数频率距离：倍频程等距，中心频率就近映射用。 */
        fun logDistance(aMilliHz: Int, bMilliHz: Int): Double {
            if (aMilliHz <= 0 || bMilliHz <= 0) return Double.MAX_VALUE
            return kotlin.math.abs(kotlin.math.ln(aMilliHz.toDouble() / bMilliHz.toDouble()))
        }

        /**
         * 自存预设数值（5 段典型中心 60/230/910/3.6k/14k Hz，增益 mB）。
         * 套用时按中心频率就近映射到设备实际频段并 clamp 到设备范围。
         */
        val PRESETS: Map<String, List<Band>> = linkedMapOf(
            PRESET_FLAT to bandsOf(0, 0, 0, 0, 0),
            "流行" to bandsOf(-100, 200, 400, 200, -100),
            "摇滚" to bandsOf(500, 300, -200, 300, 500),
            "人声" to bandsOf(-200, 0, 400, 400, 100),
            "低音增强" to bandsOf(700, 500, 100, 0, 0),
            "高音增强" to bandsOf(-200, -100, 0, 400, 600),
        )

        private fun bandsOf(vararg levelsMb: Int): List<Band> {
            val centers = listOf(60_000, 230_000, 910_000, 3_600_000, 14_000_000)
            return centers.mapIndexed { i, c -> Band(c, levelsMb.getOrElse(i) { 0 }) }
        }
    }
}
