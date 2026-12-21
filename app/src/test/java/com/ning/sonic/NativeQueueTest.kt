package com.ning.sonic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.random.Random

/**
 * 0.46 命令式队列协议 + Service 自动切歌规划（纯状态机）：
 * 命令语义、位置权威（下标跟随条目）、随机/循环与 JS 一致、
 * 无 JS 委托时不支持源跳过降级、有委托时只给首候选交回 JS。
 */
class NativeQueueTest {

    private fun e(id: String, source: String = "netease") = QueueEntry(
        entryId = id, trackId = "$source:$id", source = source, sourceId = id,
        title = "T$id", artist = "A", durationSec = 200.0,
    )

    private fun queueOf(vararg entries: QueueEntry, index: Int = 0): NativeQueue {
        val q = NativeQueue()
        q.replace(entries.toList(), index)
        return q
    }

    @Test
    fun replaceDedupesEntryIdsAndClampsIndex() {
        val q = queueOf(e("a"), e("a"), e("b"), index = 9)
        assertEquals(listOf("a", "b"), q.entries.map { it.entryId })
        assertEquals(1, q.currentIndex)
        val empty = queueOf(index = 3)
        assertEquals(-1, empty.currentIndex)
        assertNull(empty.current())
    }

    @Test
    fun enqueueNextAndEndKeepCurrent() {
        val q = queueOf(e("a"), e("c"), index = 0)
        assertTrue(q.enqueue(e("b"), next = true))
        assertEquals(listOf("a", "b", "c"), q.entries.map { it.entryId })
        assertEquals(0, q.currentIndex)
        assertTrue(q.enqueue(e("d"), next = false))
        assertEquals("d", q.entries.last().entryId)
        assertFalse("重复 entryId 入队拒绝", q.enqueue(e("b"), next = false))
        val empty = NativeQueue()
        assertTrue(empty.enqueue(e("x"), next = true))
        assertEquals(0, empty.currentIndex)
    }

    @Test
    fun removeAdjustsIndexAndReportsWasCurrent() {
        val q = queueOf(e("a"), e("b"), e("c"), index = 2)
        val r1 = q.remove("a")!!
        assertFalse(r1.wasCurrent)
        assertEquals(1, q.currentIndex)
        assertEquals("c", q.current()?.entryId)
        val r2 = q.remove("c")!!
        assertTrue(r2.wasCurrent)
        assertEquals("b", r2.newCurrent?.entryId) // 无下一首播上一首
        val r3 = q.remove("b")!!
        assertTrue(r3.wasCurrent)
        assertNull(r3.newCurrent)
        assertEquals(-1, q.currentIndex)
        assertNull(q.remove("nope"))
    }

    @Test
    fun removeCurrentMiddlePicksNextInPlace() {
        val q = queueOf(e("a"), e("b"), e("c"), index = 1)
        val r = q.remove("b")!!
        assertTrue(r.wasCurrent)
        assertEquals("c", q.current()?.entryId)
        assertEquals(1, q.currentIndex)
    }

    @Test
    fun moveKeepsCurrentEntryIdentity() {
        val q = queueOf(e("a"), e("b"), e("c"), e("d"), index = 1)
        assertTrue(q.move("d", 0))
        assertEquals(listOf("d", "a", "b", "c"), q.entries.map { it.entryId })
        assertEquals("b", q.current()?.entryId)
        assertEquals(2, q.currentIndex)
        assertTrue(q.move("b", 3))
        assertEquals("b", q.current()?.entryId)
        assertEquals(3, q.currentIndex)
        assertFalse(q.move("nope", 0))
    }

    @Test
    fun setCurrentAndReplaceEntryPreserveEntryId() {
        val q = queueOf(e("a"), e("b"), index = 0)
        assertTrue(q.setCurrent("b"))
        assertEquals(1, q.currentIndex)
        assertFalse(q.setCurrent("nope"))
        // 换源：内容变 qqmusic，entryId 不变
        assertTrue(q.replaceEntry("b", e("other", source = "qqmusic")))
        assertEquals("b", q.current()?.entryId)
        assertEquals("qqmusic", q.current()?.source)
    }

    @Test
    fun modeNormalization() {
        val q = queueOf(e("a"))
        q.setMode(repeat = "bogus", shuffle = true, tier = "bogus")
        assertEquals("off", q.repeat)
        assertTrue(q.shuffle)
        assertEquals("lossless", q.tier)
        q.setMode(repeat = "one", tier = "standard")
        assertEquals("one", q.repeat)
        assertEquals("standard", q.tier)
        assertTrue(q.shuffle) // 未传保持
    }

    @Test
    fun nextSequentialEndStopsUnlessRepeatAll() {
        val q = queueOf(e("a"), e("b"), index = 1)
        val stop = q.planNext(auto = true, delegateAvailable = false)
        assertEquals(AdvanceKind.STOP, stop.kind)
        assertEquals("end-of-queue", stop.reason)
        q.setMode(repeat = "all")
        val wrap = q.planNext(auto = true, delegateAvailable = false)
        assertEquals(listOf(0, 1).filter { it != 1 }, wrap.candidateIndices)
        // 手动 next 在队尾 repeat off 同样停（JS 语义）
        val q2 = queueOf(e("a"), e("b"), index = 1)
        assertEquals(AdvanceKind.STOP, q2.planNext(auto = false, delegateAvailable = true).kind)
    }

    @Test
    fun nextRepeatOneReplaysOnlyOnAuto() {
        val q = queueOf(e("a", source = "plugin:x"), e("b"), index = 0)
        q.setMode(repeat = "one")
        // 单曲循环重播当前已载入曲目，插件源也可（不需取链）
        assertEquals(AdvanceKind.REPLAY, q.planNext(auto = true, delegateAvailable = false).kind)
        // 手动 next 跳过单曲循环去下一首
        val manual = q.planNext(auto = false, delegateAvailable = false)
        assertEquals(listOf(1), manual.candidateIndices)
        // 错误路径不重播（防死循环）
        val err = q.planNext(auto = true, delegateAvailable = false, forError = true)
        assertEquals(listOf(1), err.candidateIndices)
    }

    @Test
    fun nextWithoutDelegateSkipsUnsupported() {
        val q = queueOf(
            e("a"), e("p", source = "plugin:bilibili"), e("l", source = "lx:kw"),
            e("b", source = "qqmusic"), e("c", source = "local"),
            index = 0,
        )
        val plan = q.planNext(auto = true, delegateAvailable = false)
        assertEquals(listOf(3), plan.candidateIndices)
        assertEquals(listOf("p", "l", "c"), plan.skippedUnsupported)
    }

    @Test
    fun nextUnsupportedOnlyStopsWithDegradationRecorded() {
        val q = queueOf(e("a"), e("p", source = "plugin:x"), e("l", source = "local"), index = 0)
        val plan = q.planNext(auto = true, delegateAvailable = false)
        assertEquals(AdvanceKind.STOP, plan.kind)
        assertEquals("unsupported-only", plan.reason)
        assertEquals(listOf("p", "l"), plan.skippedUnsupported)
    }

    @Test
    fun nextWithDelegateGivesFirstCandidateOnly() {
        // JS 存活：下一首是插件也交回 JS 取链，原生不跳过
        val q = queueOf(e("a"), e("p", source = "plugin:x"), e("b"), index = 0)
        val plan = q.planNext(auto = true, delegateAvailable = true)
        assertEquals(listOf(1), plan.candidateIndices)
        assertTrue(plan.skippedUnsupported.isEmpty())
    }

    @Test
    fun shuffleNextExcludesCurrentAndCoversOthers() {
        val q = queueOf(e("a"), e("b"), e("c"), e("d"), index = 1)
        q.setMode(shuffle = true)
        val plan = q.planNext(auto = true, delegateAvailable = false, random = Random(42))
        assertEquals(setOf(0, 2, 3), plan.candidateIndices.toSet())
        // 有委托只取随机首候选
        val one = q.planNext(auto = false, delegateAvailable = true, random = Random(42))
        assertEquals(1, one.candidateIndices.size)
        assertTrue(one.candidateIndices[0] != 1)
        // 单曲队列随机重播当前（JS pickShuffleIndex 语义）
        val single = queueOf(e("a"), index = 0)
        single.setMode(shuffle = true)
        assertEquals(listOf(0), single.planNext(auto = true, delegateAvailable = false).candidateIndices)
    }

    @Test
    fun prevRestartAfterThreeSeconds() {
        val q = queueOf(e("a", source = "plugin:x"), e("b"), index = 1)
        assertEquals(AdvanceKind.RESTART, q.planPrev(3.1, delegateAvailable = false).kind)
        assertEquals(listOf(0), q.planPrev(3.0, delegateAvailable = true).candidateIndices)
    }

    @Test
    fun prevAtStartReplaysFirstOrWrapsWithRepeatAll() {
        val q = queueOf(e("a"), e("b"), e("c"), index = 0)
        assertEquals(listOf(0), q.planPrev(0.0, delegateAvailable = false).candidateIndices)
        q.setMode(repeat = "all")
        assertEquals(listOf(2, 1), q.planPrev(0.0, delegateAvailable = false).candidateIndices)
    }

    @Test
    fun prevWithoutDelegateSkipsUnsupportedBackwards() {
        val q = queueOf(e("a", source = "kuwo"), e("p", source = "plugin:x"), e("b"), index = 2)
        val plan = q.planPrev(0.0, delegateAvailable = false)
        assertEquals(listOf(0), plan.candidateIndices)
        assertEquals(listOf("p"), plan.skippedUnsupported)
    }

    @Test
    fun emptyQueuePlans() {
        val q = NativeQueue()
        assertEquals(AdvanceKind.EMPTY, q.planNext(auto = true, delegateAvailable = false).kind)
        assertEquals(AdvanceKind.EMPTY, q.planPrev(0.0, delegateAvailable = false).kind)
        assertFalse(q.isLastInOrder())
    }

    @Test
    fun supportedSourcesMatchNativeResolver() {
        assertEquals(NativeResolver.SUPPORTED, NativeQueue.SUPPORTED_SOURCES)
        assertTrue(e("a", "bodian").nativeSupported)
        assertFalse(e("a", "itunes").nativeSupported)
        assertFalse(e("a", "custom").nativeSupported)
        assertFalse(e("a", "demo").nativeSupported)
    }

    @Test
    fun localContentDirectLoadSupportedHttpNot() {
        val local = e("l", source = "local").copy(
            audioUrl = "content://media/external/audio/media/42")
        assertTrue(local.nativeSupported)
        assertEquals("content://media/external/audio/media/42", local.directUrl)
        val httpLocal = e("l2", source = "local").copy(audioUrl = "https://x.example/a.mp3")
        assertFalse("http 临时地址不算原生直载", httpLocal.nativeSupported)
        assertNull(httpLocal.directUrl)
        // 无 JS 时本地 content 条目是候选而非跳过
        val q = queueOf(e("a"), local, index = 0)
        assertEquals(listOf(1), q.planNext(auto = true, delegateAvailable = false).candidateIndices)
    }

    @Test
    fun revisionBumpsOnEveryMutation() {
        val q = queueOf(e("a"), e("b"), index = 0)
        val r0 = q.revision
        q.enqueue(e("c"), next = false)
        q.move("c", 0)
        q.setCurrent("b")
        q.remove("c")
        q.setMode(shuffle = true)
        assertEquals(r0 + 5, q.revision)
    }
}
