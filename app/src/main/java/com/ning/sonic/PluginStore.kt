package com.ning.sonic

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.net.URL
import java.security.MessageDigest
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * 插件音源的存储与导入审查（MusicFree + LX 协议兼容层）。
 * LX 只做播放器侧协议兼容：不预置任何 LX 音源脚本，不内置/推荐解析源链接。
 *
 * 安全模型：
 * - 脚本只以本地文件形式存在，导入时算 SHA-256 固定版本；srcUrl 只记录、绝不跟随更新。
 * - 导入前静态扫描：危险 API 直接拒绝，可疑特征警告分级，用户确认后才启用。
 * - 插件 userVariables 中的密码类值走 CredentialStore（Keystore AES-GCM），不落明文 meta，
 *   且永不注入沙箱（0.13）：脚本拿不到明文密码，需要密码的插件（如 Navidrome 类）
 *   在 Sonic 中明确不支持，原生层也不代填——避免凭证进入不可信脚本的任何路径。
 * - 插件联网域名白名单 = 导入确认时展示的静态域名（+预置清单 extraDomains），
 *   运行时由 PluginNetGuard 逐跳强制执行。
 * - 预置插件来自 assets/plugins/preset-manifest.json，逐个校验哈希后安装、默认启用。
 */
object PluginStore {

    private const val TAG = "SonicPlugin"
    const val MAX_PLUGIN_BYTES = 1024 * 1024

    private val pending = ConcurrentHashMap<String, PendingImport>()
    private val pendingLock = Any()

    // 0.16.1：待确认导入 5 分钟过期、最多保留 8 份（每份代码上限 1MB），
    // 反复扫描不确认不再长期占内存；新导入/确认时顺手清过期、超限淘汰最旧。
    // 0.17.1：超限/空脚本在扫描与入缓存前按 UTF-8 字节硬拒绝，拒绝项
    // （含扫描未通过）不进 pending；容量检查+插入在同一锁内原子完成；
    // 定时清理线程每分钟清过期，不再只靠下次操作惰性触发。
    private const val PENDING_TTL_MS = 5 * 60_000L
    private const val PENDING_MAX = 8

    private val pendingCleaner =
        java.util.concurrent.Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "sonic-pending-cleaner").apply { isDaemon = true }
        }.apply {
            scheduleAtFixedRate(
                { synchronized(pendingLock) { prunePendingLocked() } },
                60, 60, java.util.concurrent.TimeUnit.SECONDS
            )
        }

    private data class PendingImport(
        val code: String,
        val scan: JSONObject,
        val sourceLabel: String,
        val sourceUrl: String,
        val createdAtMs: Long = System.currentTimeMillis()
    )

    /** 调用方须持 pendingLock。清过期；为新插入腾位时淘汰最旧至上限-1。 */
    private fun prunePendingLocked(forInsert: Boolean = false) {
        val now = System.currentTimeMillis()
        pending.entries.removeIf { now - it.value.createdAtMs > PENDING_TTL_MS }
        val cap = if (forInsert) PENDING_MAX - 1 else PENDING_MAX
        while (pending.size > cap) {
            val oldest = pending.entries.minByOrNull { it.value.createdAtMs } ?: break
            pending.remove(oldest.key)
        }
    }

    private fun rootDir(context: Context): File =
        File(context.filesDir, "plugins").apply { mkdirs() }

    private fun pluginDir(context: Context, id: String): File =
        File(rootDir(context), id)

    fun sha256(text: String): String =
        MessageDigest.getInstance("SHA-256")
            .digest(text.toByteArray(Charsets.UTF_8))
            .joinToString("") { "%02x".format(it) }

    /* ---------------- 静态扫描 ---------------- */

    private val rejectPatterns = listOf(
        Regex("""\beval\s*\(""") to "使用 eval 动态执行代码",
        Regex("""new\s+Function\s*\(""") to "使用 Function 构造器动态执行代码",
        Regex("""\bimportScripts\s*\(""") to "使用 importScripts 加载远程代码",
        Regex("""document\.write\s*\(""") to "使用 document.write 注入内容",
        Regex("""\bWebSocket\b""") to "使用 WebSocket 长连接",
        Regex("""RTCPeerConnection""") to "使用 WebRTC",
        Regex("""sendBeacon""") to "使用 sendBeacon 上报",
        Regex("""localStorage|sessionStorage|indexedDB""") to "试图访问浏览器存储",
        Regex("""SonicNative|PluginHost""") to "试图直接访问原生桥",
        Regex("""require\s*\(\s*['"](fs|child_process|os|path|net|http|https)['"]""") to
            "require 了 Node 系统模块"
    )

    private val knownModules = setOf(
        "axios", "cheerio", "crypto-js", "dayjs", "he", "qs", "big-integer"
    )

    fun scan(code: String): JSONObject {
        val rejects = JSONArray()
        val warnings = JSONArray()
        val bytes = code.toByteArray(Charsets.UTF_8).size
        if (bytes == 0) rejects.put("脚本为空")
        if (bytes > MAX_PLUGIN_BYTES) rejects.put("脚本超过 1MB 上限（${bytes} 字节）")

        for ((pattern, label) in rejectPatterns) {
            if (pattern.containsMatchIn(code)) rejects.put(label)
        }

        // require 模块清单：未知模块运行时会明确报错，这里先警告
        val modules = JSONArray()
        Regex("""require\s*\(\s*['"]([^'"]+)['"]""").findAll(code).forEach { m ->
            val mod = m.groupValues[1]
            modules.put(mod)
            if (mod !in knownModules) warnings.put("依赖未支持的模块：$mod（调用时会报错）")
        }

        // 域名清单（字面量）
        val domains = sortedSetOf<String>()
        Regex("""https?://([A-Za-z0-9.-]+(?::\d+)?)""").findAll(code).forEach { m ->
            domains.add(m.groupValues[1].lowercase())
        }
        if (domains.any { it.startsWith("127.") || it == "localhost" }) {
            warnings.put("脚本引用了本地地址（localhost），手机上通常不可达")
        }
        if (Regex("""http://""").containsMatchIn(code)) {
            warnings.put("脚本含明文 http 地址")
        }

        // 混淆特征
        val lines = code.lines()
        val maxLine = lines.maxOfOrNull { it.length } ?: 0
        if (maxLine > 2000) warnings.put("存在超长行（$maxLine 字符），疑似混淆/压缩")
        val hexEscapes = Regex("""\\x[0-9a-fA-F]{2}""").findAll(code).count()
        if (hexEscapes > 50) warnings.put("大量十六进制转义（$hexEscapes 处），疑似混淆")
        if (Regex("""\batob\s*\(""").containsMatchIn(code)) {
            warnings.put("使用 atob 解码，可能隐藏字符串")
        }
        if (code.contains("srcUrl")) {
            warnings.put("插件声明了 srcUrl 自更新地址：本 App 只记录、不跟随更新")
        }
        if (Regex("""type\s*:\s*['"]password['"]""").containsMatchIn(code)) {
            warnings.put("插件索要密码类配置：Sonic 不向脚本注入明文密码，此类插件（如 Navidrome）将无法登录")
        }
        if (code.contains("customApiUrl")) {
            warnings.put("插件支持自定义解析接口地址（customApiUrl），默认不填")
        }

        // 元信息字段优先从 module.exports 段提取，避免误取插件内部同名字段
        // （如 bilibili 内部请求参数 platform: "pc"）
        val exportsSection = code.substringAfterLast("module.exports", code)
        fun field(name: String): String =
            Regex("""\b$name\s*:\s*['"]([^'"]{1,120})['"]""").find(exportsSection)?.groupValues?.get(1)
                ?: Regex("""\b$name\s*:\s*['"]([^'"]{1,120})['"]""").find(code)?.groupValues?.get(1)
                ?: ""

        val capabilities = JSONArray()
        for (cap in listOf(
            "search", "getMediaSource", "getLyric", "getAlbumInfo",
            "getArtistWorks", "getTopLists", "getRecommendSheetsByTag",
            "importMusicSheet", "importMusicItem"
        )) {
            if (Regex("""\b$cap\b""").containsMatchIn(code)) capabilities.put(cap)
        }

        // 协议识别：LX（globalThis.lx/window.lx + EVENT_NAMES/inited）vs MusicFree（module.exports）
        val isLx = Regex("""(globalThis|window)\.lx\b""").containsMatchIn(code) &&
            (code.contains("EVENT_NAMES") || code.contains("inited"))
        val protocol = if (isLx) "lx" else "musicfree"
        // LX 元数据头（文件头块注释 @name/@description/@version/@author/@homepage）
        fun headerField(name: String): String {
            val head = code.take(4096)
            return Regex("""(?m)^\s?\*\s?@$name\s+(.+)$""").find(head)
                ?.groupValues?.get(1)?.trim()?.take(120) ?: ""
        }
        val lxSources = JSONArray()
        val lxActions = JSONArray()
        val lxQualitys = JSONArray()
        if (isLx) {
            for (key in listOf("kw", "kg", "tx", "wy", "mg", "local")) {
                if (Regex("""\b$key\s*:""").containsMatchIn(code)) lxSources.put(key)
            }
            for (act in listOf("musicUrl", "lyric", "pic")) {
                if (code.contains(act)) lxActions.put(act)
            }
            for (q in listOf("128k", "320k", "flac24bit", "flac")) {
                if (code.contains(q)) lxQualitys.put(q)
            }
            if (lxSources.length() == 0) {
                warnings.put("未静态识别到 LX 声明源（kw/kg/tx/wy/mg/local），以运行时 inited 声明为准")
            }
            if (code.contains("updateAlert")) {
                warnings.put("脚本含 updateAlert 更新提示：本 App 只记日志、不展示、不跟随更新")
            }
            warnings.put("LX 源仅取链（musicUrl，local 另含 lyric/pic），不提供搜索")
        }

        return JSONObject()
            .put("protocol", protocol)
            .put("lxSources", lxSources)
            .put("lxActions", lxActions)
            .put("lxQualitys", lxQualitys)
            .put("description", if (isLx) headerField("description") else "")
            .put("homepage", if (isLx) headerField("homepage") else "")
            .put("ok", rejects.length() == 0)
            .put("rejects", rejects)
            .put("warnings", warnings)
            .put("domains", JSONArray(domains.toList()))
            .put("modules", modules)
            .put("capabilities", if (isLx) lxActions else capabilities)
            .put("platform", if (isLx) headerField("name") else field("platform"))
            .put("version", if (isLx) headerField("version") else field("version"))
            .put("author", if (isLx) headerField("author") else field("author"))
            .put("srcUrl", field("srcUrl"))
            .put("hash", sha256(code))
            .put("size", bytes)
    }

    /* ---------------- 导入 ---------------- */

    /** 扫描待导入脚本，返回含 pendingId 的扫描结果；用户确认后调 confirmInstall。 */
    fun prepareImport(code: String, sourceLabel: String, sourceUrl: String): JSONObject {
        // 0.17.1：入缓存前硬限——超限/空脚本不扫描、不算哈希、不进 pending
        val bytes = code.toByteArray(Charsets.UTF_8).size
        if (bytes == 0 || bytes > MAX_PLUGIN_BYTES) {
            return JSONObject()
                .put("ok", false)
                .put(
                    "rejects",
                    JSONArray().put(
                        if (bytes == 0) "脚本为空"
                        else "脚本超过 1MB 上限（$bytes 字节）"
                    )
                )
                .put("warnings", JSONArray())
                .put("domains", JSONArray())
                .put("capabilities", JSONArray())
                .put("platform", "")
                .put("version", "")
                .put("hash", "")
                .put("size", bytes)
                .put("sourceLabel", sourceLabel)
                .put("sourceUrl", sourceUrl)
        }
        val scan = scan(code)
        if (!scan.optBoolean("ok")) {
            // 扫描未通过不进待确认缓存（UI 本就不会确认，留着只占内存）
            return JSONObject(scan.toString())
                .put("sourceLabel", sourceLabel)
                .put("sourceUrl", sourceUrl)
        }
        val pendingId = UUID.randomUUID().toString()
        synchronized(pendingLock) {
            prunePendingLocked(forInsert = true)
            pending[pendingId] = PendingImport(code, scan, sourceLabel, sourceUrl)
        }
        return JSONObject(scan.toString())
            .put("pendingId", pendingId)
            .put("sourceLabel", sourceLabel)
            .put("sourceUrl", sourceUrl)
    }

    fun confirmInstall(context: Context, pendingId: String): JSONObject {
        val item = synchronized(pendingLock) {
            val removed = pending.remove(pendingId)
            prunePendingLocked()
            removed
        }
        if (item == null ||
            System.currentTimeMillis() - item.createdAtMs > PENDING_TTL_MS
        ) {
            return errorJson("PENDING_EXPIRED", "导入会话已失效（超过 5 分钟），请重新导入")
        }
        if (!item.scan.optBoolean("ok")) {
            return errorJson("SCAN_REJECTED", "脚本未通过安全扫描，已拒绝安装")
        }
        val meta = install(
            context, item.code, item.scan,
            sourceLabel = item.sourceLabel, sourceUrl = item.sourceUrl,
            preset = false, enabled = true
        )
        return JSONObject().put("ok", true).put("plugin", meta)
    }

    private fun slugify(platform: String, hash: String, protocol: String = "musicfree"): String {
        val base = platform.lowercase()
            .replace(Regex("[^a-z0-9]+"), "-").trim('-')
            .ifEmpty { "plugin" }
        val prefix = if (protocol == "lx") "lx" else "mf"
        return "$prefix-$base-${hash.take(8)}"
    }

    @Synchronized
    private fun install(
        context: Context, code: String, scan: JSONObject,
        sourceLabel: String, sourceUrl: String, preset: Boolean, enabled: Boolean,
        extraDomains: List<String> = emptyList()
    ): JSONObject {
        val hash = scan.optString("hash")
        val id = slugify(scan.optString("platform"), hash, scan.optString("protocol", "musicfree"))
        val dir = pluginDir(context, id).apply { mkdirs() }
        File(dir, "plugin.js").writeText(code, Charsets.UTF_8)
        val meta = JSONObject()
            .put("id", id)
            .put("platform", scan.optString("platform").ifEmpty { id })
            .put("version", scan.optString("version"))
            .put("author", scan.optString("author"))
            .put("hash", hash)
            .put("size", scan.optInt("size"))
            .put("domains", JSONArray(
                ((scan.optJSONArray("domains")?.let { arr ->
                    List(arr.length()) { arr.optString(it) }
                } ?: emptyList()) + extraDomains)
                    .map { it.lowercase() }.distinct().sorted()
            ))
            .put("allowPrivateNetwork", false)
            .put("blockedDomains", JSONArray())
            .put("capabilities", scan.optJSONArray("capabilities") ?: JSONArray())
            .put("warnings", scan.optJSONArray("warnings") ?: JSONArray())
            .put("srcUrl", scan.optString("srcUrl"))
            .put("sourceLabel", sourceLabel)
            .put("sourceUrl", sourceUrl)
            .put("protocol", scan.optString("protocol", "musicfree"))
            .put("lxSources", scan.optJSONArray("lxSources") ?: JSONArray())
            .put("lxActions", scan.optJSONArray("lxActions") ?: JSONArray())
            .put("lxQualitys", scan.optJSONArray("lxQualitys") ?: JSONArray())
            .put("description", scan.optString("description"))
            .put("homepage", scan.optString("homepage"))
            .put("preset", preset)
            .put("enabled", enabled)
            .put("installedAt", System.currentTimeMillis())
        File(dir, "meta.json").writeText(meta.toString(), Charsets.UTF_8)
        Log.i(TAG, "plugin installed: $id preset=$preset hash=${hash.take(12)}")
        return meta
    }

    /* ---------------- 预置 ---------------- */

    /** 首次启动时把 assets 里的可信预置插件按清单哈希校验后安装（已装则跳过）。 */
    @Synchronized
    fun installPresets(context: Context) {
        try {
            val manifestText = context.assets.open("plugins/preset-manifest.json")
                .bufferedReader(Charsets.UTF_8).readText()
            val entries = JSONObject(manifestText).optJSONArray("plugins") ?: return
            for (i in 0 until entries.length()) {
                val entry = entries.optJSONObject(i) ?: continue
                val file = entry.optString("file")
                val expectedHash = entry.optString("sha256")
                if (file.isEmpty() || expectedHash.isEmpty()) continue
                val code = context.assets.open("plugins/$file")
                    .bufferedReader(Charsets.UTF_8).readText()
                if (sha256(code) != expectedHash) {
                    Log.w(TAG, "preset hash mismatch, skipped: $file")
                    continue
                }
                val scan = scan(code)
                if (!scan.optBoolean("ok")) {
                    Log.w(TAG, "preset scan rejected, skipped: $file")
                    continue
                }
                val id = slugify(scan.optString("platform"), expectedHash, scan.optString("protocol", "musicfree"))
                // 清单可声明 enabled:false（如歌词千寻取词已失效）：不新装；
                // 已装的禁用（保留文件与哈希可追溯，用户可在设置页移除）。
                if (!entry.optBoolean("enabled", true)) {
                    if (File(pluginDir(context, id), "meta.json").exists()) {
                        setEnabled(context, id, false)
                    }
                    Log.i(TAG, "preset disabled by manifest: $file")
                    continue
                }
                val extraDomains = entry.optJSONArray("extraDomains")?.let { arr ->
                    List(arr.length()) { arr.optString(it) }
                } ?: emptyList()
                if (File(pluginDir(context, id), "meta.json").exists()) {
                    // 已装预置：刷新域名白名单（0.13 起运行时强制执行），保留启停状态
                    refreshPresetDomains(context, id, scan, extraDomains)
                    continue
                }
                install(
                    context, code, scan,
                    sourceLabel = entry.optString("source", "预置可信源"),
                    sourceUrl = "", preset = true, enabled = true,
                    extraDomains = extraDomains
                )
            }
        } catch (e: Exception) {
            Log.w(TAG, "installPresets failed: ${e.message}")
        }
    }

    /** 已装预置插件的白名单刷新：静态域名 + 清单 extraDomains，其余字段不动。 */
    @Synchronized
    private fun refreshPresetDomains(
        context: Context, id: String, scan: JSONObject, extraDomains: List<String>
    ) {
        val meta = meta(context, id) ?: return
        val scanned = scan.optJSONArray("domains")?.let { arr ->
            List(arr.length()) { arr.optString(it) }
        } ?: emptyList()
        meta.put("domains", JSONArray(
            (scanned + extraDomains).map { it.lowercase() }.distinct().sorted()
        ))
        if (!meta.has("allowPrivateNetwork")) meta.put("allowPrivateNetwork", false)
        if (!meta.has("blockedDomains")) meta.put("blockedDomains", JSONArray())
        File(pluginDir(context, id), "meta.json")
            .writeText(meta.toString(), Charsets.UTF_8)
    }

    /* ---------------- 查询与管理 ---------------- */

    fun list(context: Context): JSONArray {
        val out = JSONArray()
        rootDir(context).listFiles()?.sortedBy { it.name }?.forEach { dir ->
            val metaFile = File(dir, "meta.json")
            if (metaFile.exists()) {
                try {
                    out.put(JSONObject(metaFile.readText(Charsets.UTF_8)))
                } catch (e: Exception) {
                    Log.w(TAG, "bad meta in ${dir.name}: ${e.message}")
                }
            }
        }
        return out
    }

    fun meta(context: Context, id: String): JSONObject? {
        if (!id.matches(Regex("[A-Za-z0-9-]+"))) return null
        val f = File(pluginDir(context, id), "meta.json")
        if (!f.exists()) return null
        return try {
            JSONObject(f.readText(Charsets.UTF_8))
        } catch (e: Exception) {
            null
        }
    }

    fun code(context: Context, id: String): String? {
        if (!id.matches(Regex("[A-Za-z0-9-]+"))) return null
        val f = File(pluginDir(context, id), "plugin.js")
        if (!f.exists()) return null
        val text = f.readText(Charsets.UTF_8)
        // 每次加载复核哈希：文件被篡改则拒绝运行
        val expected = meta(context, id)?.optString("hash") ?: ""
        if (expected.isNotEmpty() && sha256(text) != expected) {
            Log.w(TAG, "plugin hash mismatch at load, refused: $id")
            return null
        }
        return text
    }

    @Synchronized
    fun setEnabled(context: Context, id: String, enabled: Boolean): JSONObject {
        val meta = meta(context, id) ?: return errorJson("NOT_FOUND", "插件不存在")
        meta.put("enabled", enabled)
        val writeMeta = {
            File(pluginDir(context, id), "meta.json")
                .writeText(meta.toString(), Charsets.UTF_8)
        }
        if (!enabled) PluginRuntime.shutdownWith(id, writeMeta) else writeMeta()
        return JSONObject().put("ok", true).put("plugin", meta)
    }

    @Synchronized
    fun remove(context: Context, id: String): JSONObject {
        if (!id.matches(Regex("[A-Za-z0-9-]+"))) return errorJson("BAD_ID", "插件 id 不合法")
        PluginRuntime.shutdown(id)
        CredentialStore.clear(context, "plugin:$id")
        pluginDir(context, id).deleteRecursively()
        return JSONObject().put("ok", true)
    }

    /* ---------------- userVariables ---------------- */

    /**
     * 注入沙箱的插件配置值（0.13 起）：只含非密码类普通值。
     * 密码类键（password/token/secret 等）与 CredentialStore 中的值一律不注入，
     * 脚本无法拿到明文凭证；需要密码登录的插件明确不支持（导入/设置 UI 已说明）。
     */
    fun publicUserVariables(context: Context, id: String): JSONObject {
        val meta = meta(context, id) ?: return JSONObject()
        val stored = meta.optJSONObject("userVariableValues") ?: JSONObject()
        val values = JSONObject()
        for (k in stored.keys()) {
            if (!PluginNetGuard.isSecretKey(k)) values.put(k, stored.opt(k))
        }
        return values
    }

    /** 插件的全部凭证值（仅原生层用于外发拦截比对，绝不注入沙箱/不记日志）。 */
    fun secretValues(context: Context, id: String): List<String> {
        val out = mutableListOf<String>()
        out += CredentialStore.cookies(context, "plugin:$id").values
        val stored = meta(context, id)?.optJSONObject("userVariableValues")
        if (stored != null) {
            for (k in stored.keys()) {
                if (PluginNetGuard.isSecretKey(k)) out += stored.optString(k)
            }
        }
        return out.filter { it.length >= 4 }
    }

    /** 运行时域名白名单（导入确认时展示的静态域名 + 预置 extraDomains）。 */
    fun allowedDomains(context: Context, id: String): List<String> {
        val arr = meta(context, id)?.optJSONArray("domains") ?: return emptyList()
        return List(arr.length()) { arr.optString(it) }.filter { it.isNotEmpty() }
    }

    fun allowPrivateNetwork(context: Context, id: String): Boolean =
        meta(context, id)?.optBoolean("allowPrivateNetwork", false) ?: false

    /** 用户逐插件开关：允许该插件访问局域网（自建服务类），默认关。 */
    @Synchronized
    fun setAllowPrivateNetwork(context: Context, id: String, allow: Boolean): JSONObject {
        val meta = meta(context, id) ?: return errorJson("NOT_FOUND", "插件不存在")
        meta.put("allowPrivateNetwork", allow)
        File(pluginDir(context, id), "meta.json")
            .writeText(meta.toString(), Charsets.UTF_8)
        return JSONObject().put("ok", true).put("plugin", meta)
    }

    /** 记录被白名单/内网守卫拦截的域名，设置页可见（去重、封顶）。 */
    @Synchronized
    fun noteBlockedDomain(context: Context, id: String, host: String) {
        try {
            val meta = meta(context, id) ?: return
            val arr = meta.optJSONArray("blockedDomains") ?: JSONArray()
            val existing = List(arr.length()) { arr.optString(it) }
            if (host in existing) return
            val next = (existing + host).takeLast(20)
            meta.put("blockedDomains", JSONArray(next))
            File(pluginDir(context, id), "meta.json")
                .writeText(meta.toString(), Charsets.UTF_8)
        } catch (e: Exception) {
            Log.w(TAG, "noteBlockedDomain failed: ${e.message}")
        }
    }

    /* ---------------- 备份恢复（0.22.0） ----------------
     * 导出只给清单白名单（+可选非预置脚本）；enabled/allowPrivateNetwork/
     * domains/srcUrl/sourceUrl/userVariableValues 永不导出。
     * 导入：逐个重扫+哈希比对，暂存目录组装后整批提交，失败回滚；
     * 一律 enabled=false、allowPrivateNetwork=false、domains 只认重扫结果。 */

    fun exportForBackup(context: Context, includeScripts: Boolean): JSONArray {
        val out = JSONArray()
        val metas = list(context)
        for (i in 0 until metas.length()) {
            val m = metas.optJSONObject(i) ?: continue
            val item = JSONObject()
                .put("id", m.optString("id"))
                .put("platform", m.optString("platform"))
                .put("version", m.optString("version"))
                .put("author", m.optString("author"))
                .put("hash", m.optString("hash"))
                .put("protocol", m.optString("protocol", "musicfree"))
                .put("description", m.optString("description"))
                .put("homepage", m.optString("homepage"))
                .put("preset", m.optBoolean("preset"))
            if (includeScripts && !m.optBoolean("preset")) {
                code(context, m.optString("id"))?.let { item.put("code", it) }
            }
            out.put(item)
        }
        return out
    }

    @Synchronized
    fun importFromBackup(context: Context, plugins: JSONArray, overwrite: Boolean): JSONObject {
        val root = rootDir(context)
        val stamp = System.currentTimeMillis()
        val staging = File(root, ".backup-staging-$stamp").apply { mkdirs() }
        val trash = File(root, ".backup-trash-$stamp").apply { mkdirs() }
        val journal = File(root, ".backup-journal-$stamp.json")
        var installed = 0
        var skipped = 0
        val rejected = JSONArray()
        val committed = mutableListOf<String>()
        try {
            // 阶段一：全部校验+暂存，任一脚本被拒只跳过该插件，不中断整批
            val staged = mutableListOf<Pair<String, File>>()
            for (i in 0 until plugins.length().coerceAtMost(64)) {
                val p = plugins.optJSONObject(i) ?: continue
                val platform = p.optString("platform").ifEmpty { "未命名插件" }
                if (p.optBoolean("preset")) { skipped++; continue }
                val codeText = p.optString("code")
                if (codeText.isEmpty()) { skipped++; continue }
                if (codeText.toByteArray(Charsets.UTF_8).size > MAX_PLUGIN_BYTES) {
                    rejected.put("$platform：脚本超过 1MB"); continue
                }
                val expectedHash = p.optString("hash")
                if (expectedHash.isNotEmpty() && sha256(codeText) != expectedHash) {
                    rejected.put("$platform：哈希与备份清单不一致"); continue
                }
                val scan = scan(codeText)
                if (!scan.optBoolean("ok")) {
                    rejected.put("$platform：未通过安全扫描"); continue
                }
                val id = slugify(
                    scan.optString("platform"), scan.optString("hash"),
                    scan.optString("protocol", "musicfree")
                )
                if (!overwrite && File(pluginDir(context, id), "meta.json").exists()) {
                    skipped++; continue
                }
                val dir = File(staging, id).apply { mkdirs() }
                File(dir, "plugin.js").writeText(codeText, Charsets.UTF_8)
                val meta = JSONObject()
                    .put("id", id)
                    .put("platform", scan.optString("platform").ifEmpty { id })
                    .put("version", scan.optString("version"))
                    .put("author", scan.optString("author"))
                    .put("hash", scan.optString("hash"))
                    .put("size", scan.optInt("size"))
                    .put("domains", scan.optJSONArray("domains") ?: JSONArray())
                    .put("allowPrivateNetwork", false)
                    .put("blockedDomains", JSONArray())
                    .put("capabilities", scan.optJSONArray("capabilities") ?: JSONArray())
                    .put("warnings", scan.optJSONArray("warnings") ?: JSONArray())
                    .put("srcUrl", "")
                    .put("sourceLabel", "备份恢复（待手动启用）")
                    .put("sourceUrl", "")
                    .put("protocol", scan.optString("protocol", "musicfree"))
                    .put("lxSources", scan.optJSONArray("lxSources") ?: JSONArray())
                    .put("lxActions", scan.optJSONArray("lxActions") ?: JSONArray())
                    .put("lxQualitys", scan.optJSONArray("lxQualitys") ?: JSONArray())
                    .put("description", scan.optString("description"))
                    .put("homepage", scan.optString("homepage"))
                    .put("preset", false)
                    .put("enabled", false)
                    .put("installedAt", System.currentTimeMillis())
                File(dir, "meta.json").writeText(meta.toString(), Charsets.UTF_8)
                staged.add(id to dir)
            }
            // 阶段二：写事务日志后整批提交；旧目录先移入 trash，失败可回滚
            journal.writeText(
                JSONObject().put("ids", JSONArray(staged.map { it.first })).toString(),
                Charsets.UTF_8
            )
            for ((id, dir) in staged) {
                val target = pluginDir(context, id)
                PluginRuntime.shutdown(id)
                if (target.exists()) {
                    val old = File(trash, id)
                    check(target.renameTo(old)) { "旧插件目录移出失败：$id" }
                }
                check(dir.renameTo(target)) { "插件目录提交失败：$id" }
                committed.add(id)
                installed++
            }
            trash.deleteRecursively()
            journal.delete()
            return JSONObject().put("ok", true)
                .put("installed", installed).put("skipped", skipped)
                .put("rejected", rejected)
        } catch (e: Exception) {
            // 回滚：删已提交新目录，trash 里的旧目录移回
            committed.forEach { pluginDir(context, it).deleteRecursively() }
            trash.listFiles()?.forEach { old ->
                val target = pluginDir(context, old.name)
                if (!target.exists()) old.renameTo(target)
            }
            Log.w(TAG, "plugin backup import rolled back: ${e.message}")
            return errorJson("BACKUP_IMPORT_FAILED", "插件恢复失败已回滚：${e.message}")
        } finally {
            staging.deleteRecursively()
            trash.deleteRecursively()
            journal.delete()
        }
    }

    /* ---------------- 网络日志 ---------------- */

    @Synchronized
    fun logNetwork(context: Context, pluginId: String, host: String) {
        try {
            val f = File(rootDir(context), "netlog.txt")
            if (f.exists() && f.length() > 256 * 1024) {
                val tail = f.readLines().takeLast(500)
                f.writeText(tail.joinToString("\n") + "\n", Charsets.UTF_8)
            }
            f.appendText(
                "${System.currentTimeMillis()} $pluginId $host\n", Charsets.UTF_8
            )
        } catch (e: Exception) {
            Log.w(TAG, "netlog failed: ${e.message}")
        }
    }

    fun recentNetworkLog(context: Context, limit: Int = 100): JSONArray {
        val f = File(rootDir(context), "netlog.txt")
        if (!f.exists()) return JSONArray()
        val out = JSONArray()
        f.readLines().takeLast(limit).forEach { out.put(it) }
        return out
    }

    /* ---------------- 链接下载（导入用） ---------------- */

    /**
     * 下载导入链接的脚本（仅 https、大小上限、超时），不执行。
     * 0.13：手动跟随重定向并逐跳校验——禁止 HTTPS→HTTP 降级、禁止内网目标
     * （用户粘贴的链接也可能是内网地址，防被诱导 SSRF 本机服务）。
     */
    fun downloadScript(urlText: String): String {
        var url = URL(urlText)
        require(url.protocol == "https") { "只允许 https 链接导入" }
        var redirects = 0
        while (true) {
            PluginNetGuard.checkHop(
                url, allowlist = null, allowPrivateNetwork = false,
                secrets = emptyList(), body = null, headerValues = emptyList()
            )
            // 0.42 OkHttp + GuardedDns：连接固定到已检查 IP，根治 TOCTOU
            val client = PinnedHttp.client({ false }, 10_000, 15_000)
            val req = okhttp3.Request.Builder().url(url)
                .header("User-Agent", "Aoi/${BuildConfig.VERSION_NAME} (plugin import)")
                .build()
            client.newCall(req).execute().use { resp ->
                val status = resp.code
                if (status in 301..308 && status != 304) {
                    val location = resp.header("Location")
                    require(location != null && redirects < 5) { "下载重定向次数过多" }
                    val next = URL(url, location)
                    require(!PluginNetGuard.isDowngrade(url, next)) {
                        "下载被拦截：重定向降级到 http"
                    }
                    require(next.protocol == "https") { "只允许 https 链接导入" }
                    redirects++
                    url = next
                    return@use
                }
                require(status in 200..299) { "下载失败（HTTP $status）" }
                val bytes = resp.body?.byteStream()?.use { input ->
                    val buf = ByteArray(MAX_PLUGIN_BYTES + 1)
                    var total = 0
                    while (true) {
                        val n = input.read(buf, total, buf.size - total)
                        if (n < 0) break
                        total += n
                        require(total <= MAX_PLUGIN_BYTES) { "脚本超过 1MB 上限" }
                    }
                    buf.copyOf(total)
                } ?: ByteArray(0)
                return String(bytes, Charsets.UTF_8)
            }
            // 重定向继续下一跳
            continue
        }
    }

    fun errorJson(code: String, message: String): JSONObject =
        JSONObject().put("ok", false)
            .put("error", JSONObject().put("code", code).put("message", message))
}
