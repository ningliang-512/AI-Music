package com.ning.sonic

import kotlin.random.Random

/**
 * 命令式队列协议的纯状态机（0.46.0）。
 *
 * 位置权威在原生：JS 只发命令（replace/enqueue/remove/move/setCurrent/
 * replaceEntry/setMode/clear/next/prev），Service 持有条目表与当前下标，
 * JS 按回传状态渲染。整份快照只在 replace 命令（用户点播新列表/启动
 * 无播放时恢复）出现一次，日常编辑一律增量命令，不再整份提交。
 *
 * 本文件无 Android 依赖，JVM 单测直接覆盖命令语义与自动切歌规划；
 * 取链/播放执行在 PlaybackService，规划结果（AdvancePlan）决定候选顺序。
 */
data class QueueEntry(
    val entryId: String,
    val trackId: String,
    val source: String,
    val sourceId: String,
    val mediaMid: String? = null,
    val title: String = "",
    val artist: String = "",
    val album: String = "",
    val artwork: String = "",
    val durationSec: Double = 0.0,
    val access: String? = null,
    /** 仅本地 content:// / file:// 稳定地址（http 临时地址永不入队）。 */
    val audioUrl: String? = null,
) {
    /** 本地稳定地址可原生直接 load（不取链）；跨重启靠媒体权限/持久授权。 */
    val directUrl: String? get() = audioUrl?.takeIf {
        it.startsWith("content://") || it.startsWith("file://")
    }
    /**
     * 原生可自行切歌：四内置源取链，或本地 content/file 直接 load。
     * 其余（插件/LX/custom/demo 等）明确降级：JS 存活委托 JS 取链，
     * Activity 不存在时跳过或停。通道切换不改 entryId 与位置权威。
     */
    val nativeSupported: Boolean
        get() = source in NativeQueue.SUPPORTED_SOURCES || directUrl != null
}

enum class AdvanceKind { REPLAY, RESTART, CANDIDATES, STOP, EMPTY }

data class AdvancePlan(
    val kind: AdvanceKind,
    /** 按尝试顺序排列的候选下标（CANDIDATES 时非空）。 */
    val candidateIndices: List<Int> = emptyList(),
    /** 无 JS 委托时被跳过的不支持条目 entryId（降级如实记录，不误报）。 */
    val skippedUnsupported: List<String> = emptyList(),
    val reason: String = "",
)

data class RemoveResult(
    val removed: QueueEntry,
    val wasCurrent: Boolean,
    /** 移除后当前条目（队列空为 null）；wasCurrent 时调用方负责载入它。 */
    val newCurrent: QueueEntry?,
)

class NativeQueue {
    val entries = mutableListOf<QueueEntry>()
    var currentIndex: Int = -1
        private set
    var repeat: String = "off" // off|all|one，与 JS player.repeat 一致
        private set
    var shuffle: Boolean = false
        private set
    var tier: String = "lossless"
        private set
    var revision: Long = 0
        private set

    fun current(): QueueEntry? = entries.getOrNull(currentIndex)
    fun isLastInOrder(): Boolean = currentIndex >= 0 && currentIndex == entries.size - 1
    fun indexOf(entryId: String): Int = entries.indexOfFirst { it.entryId == entryId }

    private fun bump() { revision++ }

    fun replace(
        newEntries: List<QueueEntry>,
        index: Int,
        repeat: String = this.repeat,
        shuffle: Boolean = this.shuffle,
        tier: String = this.tier,
    ) {
        entries.clear()
        // entryId 必须唯一：重复/空 id 的条目丢弃后条，防位置串位
        val seen = HashSet<String>()
        for (e in newEntries) {
            if (e.entryId.isBlank() || !seen.add(e.entryId)) continue
            entries.add(e)
        }
        currentIndex = if (entries.isEmpty()) -1 else index.coerceIn(0, entries.size - 1)
        setModeInternal(repeat, shuffle, tier)
        bump()
    }

    /** 入队：next=true 插到当前之后，否则队尾。空队列入队后当前指向它（不自动播）。 */
    fun enqueue(entry: QueueEntry, next: Boolean): Boolean {
        if (entry.entryId.isBlank() || indexOf(entry.entryId) >= 0) return false
        when {
            entries.isEmpty() -> { entries.add(entry); currentIndex = 0 }
            next && currentIndex >= 0 -> entries.add(currentIndex + 1, entry)
            else -> entries.add(entry)
        }
        bump()
        return true
    }

    fun remove(entryId: String): RemoveResult? {
        val i = indexOf(entryId)
        if (i < 0) return null
        val wasCurrent = i == currentIndex
        val removed = entries.removeAt(i)
        currentIndex = when {
            entries.isEmpty() -> -1
            wasCurrent -> minOf(i, entries.size - 1) // JS 语义：播原位置的下一首，无则上一首
            i < currentIndex -> currentIndex - 1
            else -> currentIndex
        }
        bump()
        return RemoveResult(removed, wasCurrent, current())
    }

    fun move(entryId: String, toIndex: Int): Boolean {
        val from = indexOf(entryId)
        if (from < 0 || entries.isEmpty()) return false
        val to = toIndex.coerceIn(0, entries.size - 1)
        if (from == to) return true
        val item = entries.removeAt(from)
        entries.add(to, item)
        currentIndex = when {
            currentIndex == from -> to
            from < currentIndex && to >= currentIndex -> currentIndex - 1
            from > currentIndex && to <= currentIndex -> currentIndex + 1
            else -> currentIndex
        }
        bump()
        return true
    }

    fun setCurrent(entryId: String): Boolean {
        val i = indexOf(entryId)
        if (i < 0) return false
        if (i != currentIndex) { currentIndex = i; bump() }
        return true
    }

    /** 换源替换条目内容，保留原 entryId（0.44 语义）。 */
    fun replaceEntry(entryId: String, entry: QueueEntry): Boolean {
        val i = indexOf(entryId)
        if (i < 0) return false
        entries[i] = entry.copy(entryId = entryId)
        bump()
        return true
    }

    private fun setModeInternal(repeat: String, shuffle: Boolean, tier: String) {
        this.repeat = if (repeat == "all" || repeat == "one") repeat else "off"
        this.shuffle = shuffle
        this.tier = if (tier == "high" || tier == "standard") tier else "lossless"
    }

    fun setMode(repeat: String = this.repeat, shuffle: Boolean = this.shuffle, tier: String = this.tier) {
        setModeInternal(repeat, shuffle, tier)
        bump()
    }

    fun clear() {
        entries.clear()
        currentIndex = -1
        bump()
    }

    /**
     * 下一首规划（语义与 JS next() 一致）：
     * - auto 且单曲循环 -> REPLAY（当前曲已载入，任何源可重播）；
     * - 随机：除当前外随机序（单曲队列重播当前，与 JS pickShuffleIndex 一致）；
     * - 顺序：当前之后，列表循环才绕回队首，否则到队尾 STOP；
     * - delegateAvailable（JS 存活）：只给第一个候选，不支持源/取链失败
     *   交回 JS 走插件取链/跨源 fallback，原生不抢；
     * - 无委托：候选只含四内置源，不支持条目逐个跳过并记录；全不支持
     *   或到队尾 -> STOP（停，不崩溃不误报）。
     * forError=true 时不走单曲循环重播（错误重播会死循环），按顺序找下一首。
     */
    fun planNext(auto: Boolean, delegateAvailable: Boolean, random: Random = Random.Default, forError: Boolean = false): AdvancePlan {
        if (entries.isEmpty()) return AdvancePlan(AdvanceKind.EMPTY, reason = "empty")
        if (auto && repeat == "one" && !forError && current() != null) {
            return AdvancePlan(AdvanceKind.REPLAY, reason = "repeat-one")
        }
        val order: List<Int> = when {
            shuffle && entries.size > 1 ->
                entries.indices.filter { it != currentIndex }.shuffled(random)
            shuffle -> listOf(currentIndex.coerceAtLeast(0))
            else -> {
                val after = (currentIndex + 1 until entries.size).toList()
                if (repeat == "all") after + (0 until maxOf(0, currentIndex)).toList() else after
            }
        }
        return planFromOrder(order, delegateAvailable, endReason = "end-of-queue")
    }

    /**
     * 上一首规划（与 JS prev() 一致）：进度 >3s 重启当前曲（任何源）；
     * 否则顺序上一首（随机模式 JS 也不随机上一首），列表循环才绕到队尾，
     * 队首且不循环时重播队首。降级规则同 planNext。
     */
    fun planPrev(positionSec: Double, delegateAvailable: Boolean): AdvancePlan {
        if (entries.isEmpty()) return AdvancePlan(AdvanceKind.EMPTY, reason = "empty")
        if (positionSec > 3.0 && current() != null) {
            return AdvancePlan(AdvanceKind.RESTART, reason = "restart-current")
        }
        val order: List<Int> = if (currentIndex <= 0) {
            if (repeat == "all" && entries.size > 1) {
                (entries.size - 1 downTo 1).toList()
            } else {
                listOf(0)
            }
        } else {
            val before = (currentIndex - 1 downTo 0).toList()
            if (repeat == "all") before + (entries.size - 1 downTo currentIndex + 1).toList() else before
        }
        return planFromOrder(order, delegateAvailable, endReason = "start-of-queue")
    }

    private fun planFromOrder(order: List<Int>, delegateAvailable: Boolean, endReason: String): AdvancePlan {
        if (order.isEmpty()) return AdvancePlan(AdvanceKind.STOP, reason = endReason)
        if (delegateAvailable) {
            return AdvancePlan(AdvanceKind.CANDIDATES, candidateIndices = listOf(order.first()))
        }
        val candidates = order.filter { entries[it].nativeSupported }
        val skipped = order.filter { !entries[it].nativeSupported }.map { entries[it].entryId }
        if (candidates.isEmpty()) {
            return AdvancePlan(AdvanceKind.STOP, skippedUnsupported = skipped, reason = "unsupported-only")
        }
        return AdvancePlan(
            AdvanceKind.CANDIDATES,
            candidateIndices = candidates,
            skippedUnsupported = skipped,
        )
    }

    companion object {
        val SUPPORTED_SOURCES = setOf("qqmusic", "netease", "bodian", "kuwo")
    }
}
