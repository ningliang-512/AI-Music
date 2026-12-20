package com.ning.sonic

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject

/** 0.26 设备独立 EQ 配置仓库：进程内单例、唯一写入者（Claude P0-3）。 */
class DeviceEqProfileStore private constructor(context: Context) {
    private val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

    data class Profile(
        var enabled: Boolean = false,
        var preset: String = EqualizerController.PRESET_FLAT,
        var basePreset: String = "",
        var bands: List<EqualizerController.Band> = emptyList(),
        var label: String = "",
    )

    val profiles = LinkedHashMap<String, Profile>()
    var customPresets = LinkedHashMap<String, List<EqualizerController.Band>>()
    var activeKey: String = "speaker"; private set
    var editingKey: String = "speaker"; private set
    var activeLabel: String = "手机扬声器"; private set
    var routeConfidence: String = "unknown"; private set
    var identityUnstable: Boolean = false; private set

    init { load() }

    @Synchronized fun profile(key: String): Profile =
        profiles.getOrPut(key) { profiles["bluetooth"]?.copyProfile() ?: Profile(label = labelFor(key)) }

    @Synchronized fun active(): Profile = profile(activeKey)
    @Synchronized fun editing(): Profile = profile(editingKey)

    @Synchronized fun setActive(key: String, label: String, confidence: String, unstable: Boolean) {
        val follow = editingKey == activeKey
        activeKey = key; activeLabel = label; routeConfidence = confidence; identityUnstable = unstable
        profile(key).label = label
        if (follow) editingKey = key
        persist()
    }
    @Synchronized fun setEditing(key: String) { editingKey = key; profile(key); persist() }
    @Synchronized fun save() = persist()

    @Synchronized fun resetAllProfiles() {
        profiles.values.forEach { it.enabled=false; it.preset=EqualizerController.PRESET_FLAT; it.basePreset=EqualizerController.PRESET_FLAT; it.bands=emptyList() }
        customPresets.clear(); persist()
    }

    private fun Profile.copyProfile() = Profile(enabled, preset, basePreset, bands.map{it.copy()}, label)

    private fun load() {
        val raw = prefs.getString(KEY_V2, null)
        if (raw != null) {
            try {
                val o = JSONObject(raw)
                activeKey = o.optString("activeKey", "speaker"); editingKey = o.optString("editingKey", activeKey)
                activeLabel = o.optString("activeLabel", labelFor(activeKey))
                val ps = o.optJSONObject("profiles") ?: JSONObject()
                ps.keys().forEach { k -> profiles[k] = parseProfile(ps.optJSONObject(k), k) }
                customPresets = parseCustom(o.optJSONObject("customPresets"))
            } catch (e: Exception) { profiles.clear() }
        }
        if (profiles.isEmpty()) {
            // 迁移：旧全局一套复制到五类基础配置，旧键保留作回滚依据
            val legacy = Profile(
                prefs.getBoolean("enabled", false),
                prefs.getString("preset", EqualizerController.PRESET_FLAT) ?: EqualizerController.PRESET_FLAT,
                prefs.getString("basePreset", "") ?: "",
                parseBands(prefs.getString("bands", null)?.let { runCatching{JSONArray(it)}.getOrNull() }),
            )
            customPresets = parseCustom(prefs.getString("customPresets", null)?.let { runCatching{JSONObject(it)}.getOrNull() })
            BASE_KEYS.forEach { k -> profiles[k] = legacy.copyProfile().apply { label = labelFor(k) } }
            persist()
        }
        BASE_KEYS.forEach { if (!profiles.containsKey(it)) profiles[it] = Profile(label = labelFor(it)) }
    }

    private fun parseProfile(o: JSONObject?, key: String) = Profile(
        o?.optBoolean("enabled", false) ?: false,
        o?.optString("preset", EqualizerController.PRESET_FLAT) ?: EqualizerController.PRESET_FLAT,
        o?.optString("basePreset", "") ?: "",
        parseBands(o?.optJSONArray("bands")),
        o?.optString("label", labelFor(key)) ?: labelFor(key),
    )
    private fun parseBands(arr: JSONArray?): List<EqualizerController.Band> {
        if (arr == null) return emptyList()
        return (0 until minOf(arr.length(), 32)).mapNotNull { i ->
            val o = arr.optJSONObject(i) ?: return@mapNotNull null
            val c = o.optInt("centerMilliHz", 0); if (c <= 0) null
            else EqualizerController.Band(c, o.optInt("levelMb", 0).coerceIn(-3000, 3000))
        }
    }
    private fun parseCustom(obj: JSONObject?): LinkedHashMap<String, List<EqualizerController.Band>> {
        val out = LinkedHashMap<String, List<EqualizerController.Band>>()
        obj?.keys()?.forEach { n -> val c = parseBands(obj.optJSONArray(n)); if (c.isNotEmpty() && n.isNotBlank()) out[n] = c }
        return out
    }
    fun bandsJson(list: List<EqualizerController.Band>): JSONArray {
        val a = JSONArray(); list.forEach { a.put(JSONObject().put("centerMilliHz", it.centerMilliHz).put("levelMb", it.levelMb)) }; return a
    }
    fun profileJson(p: Profile) = JSONObject().put("enabled", p.enabled).put("preset", p.preset)
        .put("basePreset", p.basePreset).put("bands", bandsJson(p.bands))
    @Synchronized fun exportJson(): JSONObject {
        val ps = JSONObject(); var bt = 0
        profiles.forEach { (k, p) ->
            when {
                k in BASE_KEYS -> ps.put(k, profileJson(p))
                k.startsWith("bluetooth") -> ps.put("bt_profile_${++bt}", profileJson(p)) // 匿名槽位，无硬件标识
            }
        }
        val custom = JSONObject(); customPresets.forEach { (n, c) -> custom.put(n, bandsJson(c)) }
        // 顶层单套字段保留兼容旧版导入（当前套）
        val cur = active()
        return JSONObject().put("schemaVersion", 2).put("deviceProfiles", ps).put("customPresets", custom)
            .put("enabled", cur.enabled).put("preset", cur.preset).put("basePreset", cur.basePreset).put("bands", bandsJson(cur.bands))
    }
    @Synchronized fun restoreJson(raw: JSONObject, merge: Boolean): Boolean {
        val ps = raw.optJSONObject("deviceProfiles")
        val newProfiles = LinkedHashMap<String, Profile>()
        if (ps != null) {
            ps.keys().forEach { k ->
                val key = when { k in BASE_KEYS -> k; k.startsWith("bt_profile_") -> "bluetooth:restored:$k"; else -> return false }
                newProfiles[key] = parseProfile(ps.optJSONObject(k), key)
            }
            if (newProfiles.isEmpty()) return false
        } else {
            val legacy = parseProfile(raw, "speaker")
            BASE_KEYS.forEach { newProfiles[it] = legacy.copyProfile().apply { label = labelFor(it) } }
        }
        val newCustom = parseCustom(raw.optJSONObject("customPresets"))
        if (merge) { profiles.putAll(newProfiles); customPresets.putAll(newCustom) }
        else { profiles.clear(); profiles.putAll(newProfiles); customPresets = newCustom }
        BASE_KEYS.forEach { if (!profiles.containsKey(it)) profiles[it] = Profile(label = labelFor(it)) }
        persist(); return true
    }
    private fun persist() {
        val ps = JSONObject()
        profiles.forEach { (k, p) -> ps.put(k, profileJson(p).put("label", p.label)) }
        val custom = JSONObject(); customPresets.forEach { (n, c) -> custom.put(n, bandsJson(c)) }
        prefs.edit().putString(KEY_V2, JSONObject()
            .put("schemaVersion", 2).put("activeKey", activeKey).put("editingKey", editingKey)
            .put("activeLabel", activeLabel).put("profiles", ps).put("customPresets", custom).toString()).apply()
    }
    companion object {
        private const val PREFS = "sonic_eq"; private const val KEY_V2 = "deviceProfilesV2"
        val BASE_KEYS = listOf("speaker", "wired", "usb", "bluetooth", "unknown")
        fun labelFor(key: String) = when (key) {
            "speaker" -> "手机扬声器"; "wired" -> "有线耳机"; "usb" -> "USB 音频"
            "bluetooth" -> "蓝牙通用"; "unknown" -> "其他设备"; else -> "蓝牙设备"
        }
        @Volatile private var instance: DeviceEqProfileStore? = null
        fun get(context: Context): DeviceEqProfileStore =
            instance ?: synchronized(this) { instance ?: DeviceEqProfileStore(context).also { instance = it } }
    }
}
