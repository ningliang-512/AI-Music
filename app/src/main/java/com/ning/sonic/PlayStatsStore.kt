package com.ning.sonic

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper
import android.os.SystemClock
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

/**
 * 播放事件存储（0.23.0 数据类第二版，Claude 审查 T5/T6）。
 *
 * 原生 SQLite 直实现（不引 Room）：一行 = 一次逻辑播放（换源沿用同一行，
 * 只更新来源字段，修 P1-6 双计数）。收听时长由 PlaybackService 在
 * onIsPlayingChanged 用 SystemClock.elapsedRealtime() 单调时钟累计墙钟，
 * 倍速不放大、改系统时间不受影响（P1-4）。有效播放 = 累计收听 ≥30s。
 * 旧历史（localStorage 同曲一条）不补算，统计只从本版上线后累计（P0-3）。
 * 删除为软删除（deleted=1 持久化），统计查询一律排除，可撤销恢复（T7）。
 *
 * 0.48 DNA 第 1 步（DB v2）：events 加 end_reason/entry_id/access/
 * end_position_ms 四列，只记录终止原因（判定在 StatsEndReason），
 * 不算亲和度、不改统计口径。end_reason NULL=未结束/旧数据，旧行保持 NULL。
 */
class PlayStatsStore(context: Context) :
    SQLiteOpenHelper(context.applicationContext, DB_NAME, null, DB_VERSION) {

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE events (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              track_key TEXT NOT NULL,
              source TEXT NOT NULL DEFAULT '',
              source_id TEXT NOT NULL DEFAULT '',
              title TEXT NOT NULL DEFAULT '',
              artist TEXT NOT NULL DEFAULT '',
              album TEXT NOT NULL DEFAULT '',
              artwork TEXT NOT NULL DEFAULT '',
              duration_sec INTEGER NOT NULL DEFAULT 0,
              started_at_ms INTEGER NOT NULL DEFAULT 0,
              listened_ms INTEGER NOT NULL DEFAULT 0,
              counted INTEGER NOT NULL DEFAULT 0,
              deleted INTEGER NOT NULL DEFAULT 0,
              end_reason TEXT,
              entry_id TEXT NOT NULL DEFAULT '',
              access TEXT,
              end_position_ms INTEGER NOT NULL DEFAULT 0
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX idx_events_key ON events(track_key)")
        db.execSQL("CREATE INDEX idx_events_started ON events(started_at_ms)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        // 逐级迁移、不删表不动旧数据。v1->v2（0.48）：单步 ALTER 加四列，
        // 旧行 end_reason/access 保持 NULL、entry_id=''、end_position_ms=0。
        // 先查现有列再加，迁移中途被杀重跑不因重复列失败。
        if (oldVersion < 2) {
            val cols = HashSet<String>()
            db.rawQuery("PRAGMA table_info(events)", null).use { c ->
                while (c.moveToNext()) cols.add(c.getString(1))
            }
            if ("end_reason" !in cols)
                db.execSQL("ALTER TABLE events ADD COLUMN end_reason TEXT")
            if ("entry_id" !in cols)
                db.execSQL("ALTER TABLE events ADD COLUMN entry_id TEXT NOT NULL DEFAULT ''")
            if ("access" !in cols)
                db.execSQL("ALTER TABLE events ADD COLUMN access TEXT")
            if ("end_position_ms" !in cols)
                db.execSQL("ALTER TABLE events ADD COLUMN end_position_ms INTEGER NOT NULL DEFAULT 0")
        }
    }

    private fun valuesFrom(obj: JSONObject): ContentValues {
        val source = obj.optString("source").take(64)
        val sourceId = obj.optString("sourceId").take(256)
        return ContentValues().apply {
            put("track_key", obj.optString("trackKey").ifBlank { "$source:$sourceId" }.take(320))
            put("source", source)
            put("source_id", sourceId)
            put("title", obj.optString("title").take(300))
            put("artist", obj.optString("artist").take(300))
            put("album", obj.optString("album").take(300))
            put("artwork", obj.optString("artwork").take(1000))
            put("duration_sec", obj.optInt("duration", 0).coerceIn(0, 86400))
            // 0.48：队列条目身份 + 权益标注（枚举归一，非枚举一律 null）
            put("entry_id", obj.optString("entryId").take(128))
            val access = StatsEndReason.normalizeAccess(obj.optString("access"))
            if (access == null) putNull("access") else put("access", access)
        }
    }

    /** 开始一次逻辑播放，返回事件 id。旧事件的未落盘片段由服务先 flush。 */
    @Synchronized
    fun begin(obj: JSONObject): Long {
        val v = valuesFrom(obj)
        v.put("started_at_ms", System.currentTimeMillis())
        v.put("listened_ms", 0L)
        v.put("counted", 0)
        v.put("deleted", 0)
        val id = writableDatabase.insert("events", null, v)
        Log.i(TAG, "stats begin id=$id key=${v.getAsString("track_key")}")
        return id
    }

    /**
     * 换源沿用同一事件：只更新来源/元数据字段（含 access/entry_id 同步），
     * listened/counted/deleted/end_reason 不动。已 finalize 的事件不许再改写
     * （切歌后换源成功的是新曲，桥层改走 begin 新事件），返回 false。
     */
    @Synchronized
    fun updateTrack(id: Long, obj: JSONObject): Boolean {
        if (id <= 0) return false
        val n = writableDatabase.update(
            "events", valuesFrom(obj), "id=? AND end_reason IS NULL", arrayOf(id.toString())
        )
        Log.i(TAG, "stats updateTrack id=$id rows=$n")
        return n > 0
    }

    /** 累计一段墙钟收听时长（单调时钟差，服务侧计算）；达 30s 置 counted。 */
    @Synchronized
    fun addListened(id: Long, deltaMs: Long): Long {
        if (id <= 0 || deltaMs <= 0) return -1
        val db = writableDatabase
        db.execSQL(
            "UPDATE events SET listened_ms = listened_ms + ?, " +
                "counted = CASE WHEN listened_ms + ? >= ? THEN 1 ELSE counted END WHERE id = ?",
            arrayOf<Any>(deltaMs, deltaMs, EFFECTIVE_MS, id)
        )
        db.rawQuery("SELECT listened_ms FROM events WHERE id=?", arrayOf(id.toString())).use {
            return if (it.moveToFirst()) it.getLong(0) else -1
        }
    }

    data class EventInfo(
        val entryId: String, val trackKey: String,
        val endReason: String?, val access: String?,
    )

    @Synchronized
    fun eventInfo(id: Long): EventInfo? {
        if (id <= 0) return null
        readableDatabase.rawQuery(
            "SELECT entry_id, track_key, end_reason, access FROM events WHERE id=?",
            arrayOf(id.toString())
        ).use { c ->
            if (!c.moveToFirst()) return null
            return EventInfo(
                c.getString(0) ?: "", c.getString(1) ?: "",
                if (c.isNull(2)) null else c.getString(2),
                if (c.isNull(3)) null else c.getString(3),
            )
        }
    }

    data class FinalizeResult(val listenedMs: Long, val access: String?)

    /**
     * 终止事件（0.48）：幂等——UPDATE ... WHERE end_reason IS NULL，
     * 已终止/不存在返回 null 不覆盖先行原因。调用方先 flush 收听段。
     */
    @Synchronized
    fun finalize(id: Long, reason: String, endPositionMs: Long): FinalizeResult? {
        if (id <= 0 || reason !in StatsEndReason.ALL) return null
        val db = writableDatabase
        val v = ContentValues().apply {
            put("end_reason", reason)
            put("end_position_ms", endPositionMs.coerceAtLeast(0L))
        }
        val n = db.update("events", v, "id=? AND end_reason IS NULL", arrayOf(id.toString()))
        if (n == 0) return null
        db.rawQuery(
            "SELECT listened_ms, access FROM events WHERE id=?", arrayOf(id.toString())
        ).use { c ->
            return if (c.moveToFirst()) FinalizeResult(
                c.getLong(0), if (c.isNull(1)) null else c.getString(1)
            ) else FinalizeResult(0L, null)
        }
    }

    /**
     * 孤儿事件回填 unknown（0.48）：进程被杀/服务销毁未 finalize 的
     * 非当前事件。当前事件除外（可能仍在播）；它被新事件取代后，
     * 下次启动或 begin 时再回填。返回回填条数。
     */
    @Synchronized
    fun backfillUnknown(exceptId: Long): Int {
        val v = ContentValues().apply { put("end_reason", StatsEndReason.UNKNOWN) }
        val n = writableDatabase.update(
            "events", v, "end_reason IS NULL AND id<>?", arrayOf(exceptId.toString())
        )
        if (n > 0) Log.i(TAG, "stats backfill unknown n=$n exceptId=$exceptId")
        return n
    }

    /** 按曲目键软删除全部事件（历史单删联动），返回被删事件 id 列表供撤销。 */
    @Synchronized
    fun softDeleteByKey(trackKey: String): JSONArray {
        val ids = JSONArray()
        val db = writableDatabase
        db.rawQuery(
            "SELECT id FROM events WHERE track_key=? AND deleted=0",
            arrayOf(trackKey)
        ).use { c -> while (c.moveToNext()) ids.put(c.getLong(0)) }
        if (ids.length() > 0) {
            val v = ContentValues().apply { put("deleted", 1) }
            db.update("events", v, "track_key=? AND deleted=0", arrayOf(trackKey))
        }
        Log.i(TAG, "stats softDelete key=$trackKey n=${ids.length()}")
        return ids
    }

    /** 撤销软删除（按 id 列表恢复）。 */
    @Synchronized
    fun restore(ids: JSONArray): Int {
        if (ids.length() == 0) return 0
        val placeholders = (0 until ids.length()).joinToString(",") { "?" }
        val args = Array(ids.length()) { ids.optLong(it).toString() }
        val v = ContentValues().apply { put("deleted", 0) }
        val n = writableDatabase.update("events", v, "id IN ($placeholders)", args)
        Log.i(TAG, "stats restore n=$n")
        return n
    }

    /** 清空历史联动：全部事件软删除，返回 id 列表供撤销。 */
    @Synchronized
    fun softDeleteAll(): JSONArray {
        val ids = JSONArray()
        val db = writableDatabase
        db.rawQuery("SELECT id FROM events WHERE deleted=0", null).use { c ->
            while (c.moveToNext()) ids.put(c.getLong(0))
        }
        if (ids.length() > 0) {
            val v = ContentValues().apply { put("deleted", 1) }
            db.update("events", v, "deleted=0", null)
        }
        return ids
    }

    /** 统计聚合（纯本地）：总时长/有效次数/常听歌手/常听歌曲/今日时长。 */
    @Synchronized
    fun query(): JSONObject {
        val db = readableDatabase
        var totalMs = 0L
        var plays = 0
        var events = 0
        var sinceMs = 0L
        db.rawQuery(
            "SELECT COALESCE(SUM(listened_ms),0), COALESCE(SUM(counted),0), COUNT(*), " +
                "COALESCE(MIN(started_at_ms),0) FROM events WHERE deleted=0",
            null
        ).use { c ->
            if (c.moveToFirst()) {
                totalMs = c.getLong(0); plays = c.getInt(1)
                events = c.getInt(2); sinceMs = c.getLong(3)
            }
        }
        // 今日收听：以事件开始日归属（本地时区零点），跨零点长播不拆分
        val cal = java.util.Calendar.getInstance().apply {
            set(java.util.Calendar.HOUR_OF_DAY, 0)
            set(java.util.Calendar.MINUTE, 0)
            set(java.util.Calendar.SECOND, 0)
            set(java.util.Calendar.MILLISECOND, 0)
        }
        var todayMs = 0L
        db.rawQuery(
            "SELECT COALESCE(SUM(listened_ms),0) FROM events WHERE deleted=0 AND started_at_ms>=?",
            arrayOf(cal.timeInMillis.toString())
        ).use { c -> if (c.moveToFirst()) todayMs = c.getLong(0) }

        val topArtists = JSONArray()
        db.rawQuery(
            "SELECT artist, SUM(counted) AS plays, SUM(listened_ms) AS ms FROM events " +
                "WHERE deleted=0 AND artist<>'' GROUP BY artist " +
                "ORDER BY plays DESC, ms DESC LIMIT 10",
            null
        ).use { c ->
            while (c.moveToNext()) {
                topArtists.put(JSONObject()
                    .put("artist", c.getString(0))
                    .put("plays", c.getInt(1))
                    .put("listenedMs", c.getLong(2)))
            }
        }
        val topTracks = JSONArray()
        db.rawQuery(
            "SELECT track_key, MAX(title), MAX(artist), MAX(artwork), " +
                "SUM(counted) AS plays, SUM(listened_ms) AS ms, COUNT(*) AS ev " +
                "FROM events WHERE deleted=0 GROUP BY track_key " +
                "ORDER BY plays DESC, ms DESC LIMIT 10",
            null
        ).use { c ->
            while (c.moveToNext()) {
                topTracks.put(JSONObject()
                    .put("trackKey", c.getString(0))
                    .put("title", c.getString(1) ?: "")
                    .put("artist", c.getString(2) ?: "")
                    .put("artwork", c.getString(3) ?: "")
                    .put("plays", c.getInt(4))
                    .put("listenedMs", c.getLong(5))
                    .put("events", c.getInt(6)))
            }
        }
        return JSONObject()
            .put("supported", true)
            .put("totalListenedMs", totalMs)
            .put("totalPlays", plays)
            .put("totalEvents", events)
            .put("todayListenedMs", todayMs)
            .put("sinceMs", sinceMs)
            .put("topArtists", topArtists)
            .put("topTracks", topTracks)
    }

    /** 0.33 听歌报告周期聚合：左闭右开、开始日归属、软删除排除；不改 query() 口径。 */
    @Synchronized
    fun queryReport(startMs: Long, endMs: Long): JSONObject {
        val db = readableDatabase
        val range = arrayOf(startMs.toString(), endMs.toString())
        var totalMs = 0L; var plays = 0; var events = 0; var unique = 0
        db.rawQuery(
            "SELECT COALESCE(SUM(listened_ms),0), COALESCE(SUM(counted),0), COUNT(*), " +
                "COUNT(DISTINCT track_key) FROM events WHERE deleted=0 AND started_at_ms>=? AND started_at_ms<?",
            range
        ).use { c -> if (c.moveToFirst()) { totalMs=c.getLong(0); plays=c.getInt(1); events=c.getInt(2); unique=c.getInt(3) } }
        val topArtists = JSONArray()
        db.rawQuery(
            "SELECT artist, SUM(counted) AS plays, SUM(listened_ms) AS ms FROM events " +
                "WHERE deleted=0 AND artist<>'' AND started_at_ms>=? AND started_at_ms<? GROUP BY artist " +
                "ORDER BY plays DESC, ms DESC LIMIT 10", range
        ).use { c -> while (c.moveToNext()) topArtists.put(JSONObject()
            .put("artist", c.getString(0)).put("plays", c.getInt(1)).put("listenedMs", c.getLong(2))) }
        // 排行标题/歌手/封面取周期内最近一次事件，不用 MAX() 拼凑
        val latest = { col: String ->
            "(SELECT $col FROM events e2 WHERE e2.track_key=e.track_key AND e2.deleted=0 " +
            "AND e2.started_at_ms>=? AND e2.started_at_ms<? ORDER BY e2.started_at_ms DESC, e2.id DESC LIMIT 1)"
        }
        val topTracks = JSONArray()
        db.rawQuery(
            "SELECT e.track_key, ${latest("title")}, ${latest("artist")}, ${latest("artwork")}, " +
                "SUM(e.counted) AS plays, SUM(e.listened_ms) AS ms, COUNT(*) AS ev FROM events e " +
                "WHERE e.deleted=0 AND e.started_at_ms>=? AND e.started_at_ms<? GROUP BY e.track_key " +
                "ORDER BY plays DESC, ms DESC LIMIT 10",
            arrayOf(startMs.toString(), endMs.toString(), startMs.toString(), endMs.toString(),
                startMs.toString(), endMs.toString(), startMs.toString(), endMs.toString())
        ).use { c -> while (c.moveToNext()) topTracks.put(JSONObject()
            .put("trackKey", c.getString(0)).put("title", c.getString(1) ?: "")
            .put("artist", c.getString(2) ?: "").put("artwork", c.getString(3) ?: "")
            .put("plays", c.getInt(4)).put("listenedMs", c.getLong(5)).put("events", c.getInt(6))) }
        // 按天：本地时区分桶（开始日归属，跨零点不拆）
        val byDay = sortedMapOf<Long, Long>()
        db.rawQuery(
            "SELECT started_at_ms, listened_ms FROM events WHERE deleted=0 AND started_at_ms>=? AND started_at_ms<?",
            range
        ).use { c -> while (c.moveToNext()) {
            val cal = java.util.Calendar.getInstance().apply {
                timeInMillis = c.getLong(0)
                set(java.util.Calendar.HOUR_OF_DAY, 0); set(java.util.Calendar.MINUTE, 0)
                set(java.util.Calendar.SECOND, 0); set(java.util.Calendar.MILLISECOND, 0)
            }
            byDay[cal.timeInMillis] = (byDay[cal.timeInMillis] ?: 0L) + c.getLong(1)
        } }
        val daily = JSONArray()
        byDay.forEach { (day, ms) -> daily.put(JSONObject().put("dayStartMs", day).put("listenedMs", ms)) }
        return JSONObject().put("supported", true)
            .put("startMs", startMs).put("endMs", endMs)
            .put("totalListenedMs", totalMs).put("totalPlays", plays)
            .put("totalEvents", events).put("uniqueTracks", unique)
            .put("topArtists", topArtists).put("topTracks", topTracks).put("daily", daily)
    }

    companion object {
        private const val TAG = "Sonic"
        private const val DB_NAME = "sonic_stats.db"
        private const val DB_VERSION = 2
        const val EFFECTIVE_MS = 30_000L

        /** 当前事件 id 跨 Activity/Service 共享（SharedPreferences）。 */
        private const val PREFS = "sonic_stats"
        private const val KEY_CURRENT = "currentEventId"

        fun currentEventId(context: Context): Long =
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getLong(KEY_CURRENT, -1L)

        fun setCurrentEventId(context: Context, id: Long) {
            context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
                .edit().putLong(KEY_CURRENT, id).apply()
        }

        /** 单调时钟（墙钟收听口径，倍速/改系统时间不影响）。 */
        fun monoNow(): Long = SystemClock.elapsedRealtime()
    }
}
