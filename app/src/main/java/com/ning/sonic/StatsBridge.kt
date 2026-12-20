package com.ning.sonic

import org.json.JSONObject

/** 播放统计与音频诊断桥接实现（0.40 从 MainActivity 抽出，行为不变）。 */
class StatsBridge(
    private val activity: MainActivity,
    private val outputDevice: () -> JSONObject,
    private val formatJson: () -> String,
    private val hasItem: () -> Boolean,
    private val playing: () -> Boolean
) {

    private fun statsStore(): PlayStatsStore = PlayStatsStore(activity)

    /** 开始一次逻辑播放：先 flush 旧事件片段，再建新事件并设为当前。 */
    fun statsBegin(json: String): String = try {
        PlaybackService.activeService?.flushStatsSegment("begin")
        val id = statsStore().begin(JSONObject(json))
        PlayStatsStore.setCurrentEventId(activity, id)
        PlaybackService.activeService?.onStatsEventBegan()
        JSONObject().put("ok", true).put("id", id).toString()
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("error", e.message ?: "statsBegin failed").toString()
    }

    /** 换源沿用同一事件，只更新来源字段（修双计数 P1-6）。 */
    fun statsUpdateTrack(json: String): String = try {
        val id = PlayStatsStore.currentEventId(activity)
        val ok = statsStore().updateTrack(id, JSONObject(json))
        JSONObject().put("ok", ok).put("id", id).toString()
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("error", e.message ?: "statsUpdate failed").toString()
    }

    fun statsQuery(): String = try {
        PlaybackService.activeService?.flushStatsSegment("query")
        PlaybackService.activeService?.onStatsEventBegan()
        statsStore().query().toString()
    } catch (e: Exception) {
        JSONObject().put("supported", false).put("error", e.message ?: "statsQuery failed").toString()
    }

    /** 0.33 听歌报告周期查询：复用 statsQuery 的 flush 路径，不改其返回。 */
    fun statsReportQuery(startMs: Long, endMs: Long): String = try {
        PlaybackService.activeService?.flushStatsSegment("report")
        PlaybackService.activeService?.onStatsEventBegan()
        statsStore().queryReport(startMs, endMs).toString()
    } catch (e: Exception) {
        JSONObject().put("supported", false).put("error", e.message ?: "statsReport failed").toString()
    }

    /** 历史单删联动：软删除该曲全部事件，返回 id 列表供撤销。 */
    fun statsDeleteTrack(trackKey: String): String = try {
        PlaybackService.activeService?.flushStatsSegment("delete")
        PlaybackService.activeService?.onStatsEventBegan()
        JSONObject().put("ok", true)
            .put("ids", statsStore().softDeleteByKey(trackKey)).toString()
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("error", e.message ?: "statsDelete failed").toString()
    }

    fun statsDeleteAll(): String = try {
        PlaybackService.activeService?.flushStatsSegment("deleteAll")
        PlaybackService.activeService?.onStatsEventBegan()
        JSONObject().put("ok", true).put("ids", statsStore().softDeleteAll()).toString()
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("error", e.message ?: "statsDeleteAll failed").toString()
    }

    fun statsRestore(idsJson: String): String = try {
        val n = statsStore().restore(org.json.JSONArray(idsJson))
        JSONObject().put("ok", true).put("restored", n).toString()
    } catch (e: Exception) {
        JSONObject().put("ok", false).put("error", e.message ?: "statsRestore failed").toString()
    }

    /** 0.16 音频诊断：输出设备/解码器/音频轨格式。蓝牙协商编码无公开 API，不硬读。 */
    fun audioDiagnostics(): String {
        return JSONObject()
            .put("output", outputDevice())
            .put("decoder", PlaybackService.audioDecoderName)
            .put(
                "format",
                if (formatJson().isEmpty()) JSONObject()
                else JSONObject(formatJson())
            )
            .put("eq", PlaybackService.activeEqController?.stateJson() ?: JSONObject().put("supported", false).put("attached", false))
            .put("hasItem", hasItem())
            .put("playing", playing())
            .toString()
    }
}
