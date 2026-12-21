package com.ning.sonic

/**
 * 0.48 Aoi DNA 第 1 步：播放事件终止原因纯判定（无 Android 依赖，JVM 单测覆盖）。
 *
 * 只记录「这次逻辑播放为什么结束」，不算亲和度、不改播放行为。
 * 九种原因挂现有入口：completed / manual_next / manual_prev / manual_select /
 * interrupted / error_skip / sleep_stop / queue_end / unknown。
 * pending = 已发生但尚未落盘的先行原因（如委托 JS 换源中的 error_skip：
 * 换源成功沿用同事件则清除，失败后切走才以它 finalize，先到先得）。
 */
object StatsEndReason {
    const val COMPLETED = "completed"
    const val MANUAL_NEXT = "manual_next"
    const val MANUAL_PREV = "manual_prev"
    const val MANUAL_SELECT = "manual_select"
    const val INTERRUPTED = "interrupted"
    const val ERROR_SKIP = "error_skip"
    const val SLEEP_STOP = "sleep_stop"
    const val QUEUE_END = "queue_end"
    const val UNKNOWN = "unknown"

    val ALL = setOf(
        COMPLETED, MANUAL_NEXT, MANUAL_PREV, MANUAL_SELECT, INTERRUPTED,
        ERROR_SKIP, SLEEP_STOP, QUEUE_END, UNKNOWN,
    )

    /** 暂停超过此阈值再切歌/选歌记 interrupted（严格大于）。 */
    const val INTERRUPTED_PAUSE_MS = 10_000L

    /** access 合法枚举与 JS normalizeTrackAccess 一致，非枚举（含伪造 free）归一为 null。 */
    fun normalizeAccess(value: String?): String? =
        if (value == "vip" || value == "paid" || value == "preview") value else null

    fun isInterrupted(isPlaying: Boolean, pauseStartedMonoMs: Long, nowMonoMs: Long): Boolean =
        !isPlaying && pauseStartedMonoMs > 0 &&
            nowMonoMs - pauseStartedMonoMs > INTERRUPTED_PAUSE_MS

    /**
     * requestAdvance 判定。返回 null = 不结束当前事件：
     * RESTART（上一首进度>3s 重启当前曲）只重置位置跟踪；EMPTY 无队列无事件可结束。
     * REPLAY（单曲循环）旧事件 completed、新事件同 entry 重开；
     * STOP 为 queue_end，唯 forError 时当前曲是因错误结束、记 error_skip。
     * CANDIDATES：forError=error_skip，auto=completed（含列表循环绕回），
     * 手动且暂停>10s=interrupted，否则 manual_next/manual_prev。
     */
    fun forAdvance(
        direction: String,
        auto: Boolean,
        forError: Boolean,
        kind: AdvanceKind,
        isPlaying: Boolean,
        pauseStartedMonoMs: Long,
        nowMonoMs: Long,
        pending: String? = null,
    ): String? = when (kind) {
        AdvanceKind.RESTART, AdvanceKind.EMPTY -> null
        AdvanceKind.REPLAY -> COMPLETED
        AdvanceKind.STOP -> if (forError) ERROR_SKIP else pending ?: QUEUE_END
        AdvanceKind.CANDIDATES -> pending ?: when {
            forError -> ERROR_SKIP
            auto -> COMPLETED
            isInterrupted(isPlaying, pauseStartedMonoMs, nowMonoMs) -> INTERRUPTED
            direction == "prev" -> MANUAL_PREV
            else -> MANUAL_NEXT
        }
    }

    /** JS 主动点播新曲（load/statsBegin 新事件）：暂停>10s 记 interrupted，auto 载入记 completed。 */
    fun forSelect(
        auto: Boolean,
        isPlaying: Boolean,
        pauseStartedMonoMs: Long,
        nowMonoMs: Long,
        pending: String? = null,
    ): String = pending ?: when {
        auto -> COMPLETED
        isInterrupted(isPlaying, pauseStartedMonoMs, nowMonoMs) -> INTERRUPTED
        else -> MANUAL_SELECT
    }

    /**
     * 新旧事件是否同一逻辑播放：entryId 双边都有时以 entryId 为准（重复曲目不串），
     * 任一为空（旧数据）退回 trackKey 比较。同一身份不 finalize 旧事件。
     */
    fun sameIdentity(
        oldEntryId: String, oldTrackKey: String,
        newEntryId: String, newTrackKey: String,
    ): Boolean =
        if (oldEntryId.isNotBlank() && newEntryId.isNotBlank()) oldEntryId == newEntryId
        else oldTrackKey.isNotBlank() && oldTrackKey == newTrackKey

    /**
     * 已终止事件同条目恢复出声（睡眠停播/队列结束/错误停止后手动恢复）：
     * JS 会话同曲不 begin，需原生补开新事件，否则收听继续记在已终止事件上、
     * 下一次终止原因被幂等挡掉。pendingStatsEntry 非空（原生切歌/REPLAY）
     * 或条目不同（JS 点播/切歌将 begin）时不补开。
     */
    fun shouldResumeBegin(
        currentEndReason: String?, currentEntryId: String,
        mediaId: String, hasPendingStatsEntry: Boolean,
    ): Boolean = currentEndReason != null && !hasPendingStatsEntry &&
        currentEntryId.isNotBlank() && currentEntryId == mediaId

    /** 前向 seek 累计是否超过时长 10%（只日志标注，不加列）。 */
    fun forwardSeekExceeds(cumulativeForwardSeekMs: Long, durationMs: Long): Boolean =
        durationMs > 0 && cumulativeForwardSeekMs * 10 > durationMs
}
