package com.ning.sonic

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** 0.48 DNA 第 1 步：终止原因纯判定（暂停阈值/RESTART 不结束/REPLAY 等）。 */
class StatsEndReasonTest {

    private fun advance(
        direction: String = "next", auto: Boolean = false, forError: Boolean = false,
        kind: AdvanceKind = AdvanceKind.CANDIDATES, isPlaying: Boolean = true,
        pauseStarted: Long = 0L, now: Long = 100_000L, pending: String? = null,
    ) = StatsEndReason.forAdvance(
        direction, auto, forError, kind, isPlaying, pauseStarted, now, pending,
    )

    @Test
    fun manualNextPrevAndAutoCompleted() {
        assertEquals("manual_next", advance())
        assertEquals("manual_prev", advance(direction = "prev"))
        assertEquals("completed", advance(auto = true))
        assertEquals("completed", advance(auto = true, direction = "prev"))
    }

    @Test
    fun restartDoesNotEndEvent() {
        assertNull(advance(direction = "prev", kind = AdvanceKind.RESTART))
        assertNull(advance(kind = AdvanceKind.EMPTY))
    }

    @Test
    fun replayIsCompleted() {
        assertEquals("completed", advance(auto = true, kind = AdvanceKind.REPLAY))
    }

    @Test
    fun stopIsQueueEndExceptError() {
        assertEquals("queue_end", advance(auto = true, kind = AdvanceKind.STOP))
        assertEquals("queue_end", advance(kind = AdvanceKind.STOP))
        assertEquals("error_skip", advance(auto = true, forError = true, kind = AdvanceKind.STOP))
    }

    @Test
    fun errorSkipAndPendingWins() {
        assertEquals("error_skip", advance(auto = true, forError = true))
        // 委托换源失败后手动切走：先行的 error_skip 不被 manual_next 覆盖
        assertEquals("error_skip", advance(pending = "error_skip"))
    }

    @Test
    fun interruptedPauseThresholdStrictlyOver10s() {
        // 暂停恰好 10s 不算 interrupted，10s+1ms 算；播放中永不算
        assertEquals("manual_next", advance(isPlaying = false, pauseStarted = 90_000L))
        assertEquals("interrupted", advance(isPlaying = false, pauseStarted = 89_999L))
        assertEquals("manual_next", advance(isPlaying = true, pauseStarted = 1L))
        assertEquals("manual_next", advance(isPlaying = false, pauseStarted = 0L))
        assertEquals(
            "interrupted",
            StatsEndReason.forSelect(false, false, 80_000L, 100_000L),
        )
        assertEquals("manual_select", StatsEndReason.forSelect(false, true, 0L, 100_000L))
        assertEquals("completed", StatsEndReason.forSelect(true, true, 0L, 100_000L))
    }

    @Test
    fun normalizeAccessEnum() {
        assertEquals("vip", StatsEndReason.normalizeAccess("vip"))
        assertEquals("paid", StatsEndReason.normalizeAccess("paid"))
        assertEquals("preview", StatsEndReason.normalizeAccess("preview"))
        assertNull(StatsEndReason.normalizeAccess("free"))
        assertNull(StatsEndReason.normalizeAccess(""))
        assertNull(StatsEndReason.normalizeAccess(null))
    }

    @Test
    fun sameIdentityEntryFirstThenTrackKey() {
        assertTrue(StatsEndReason.sameIdentity("e1", "qq:1", "e1", "wy:2"))
        assertFalse(StatsEndReason.sameIdentity("e1", "qq:1", "e2", "qq:1"))
        assertTrue(StatsEndReason.sameIdentity("", "qq:1", "e2", "qq:1"))
        assertFalse(StatsEndReason.sameIdentity("", "qq:1", "e2", "wy:2"))
        assertFalse(StatsEndReason.sameIdentity("", "", "", ""))
    }

    @Test
    fun resumeBeginOnlyForFinalizedSameEntry() {
        assertTrue(StatsEndReason.shouldResumeBegin("sleep_stop", "e1", "e1", false))
        assertTrue(StatsEndReason.shouldResumeBegin("queue_end", "e1", "e1", false))
        assertFalse(StatsEndReason.shouldResumeBegin(null, "e1", "e1", false))
        assertFalse(StatsEndReason.shouldResumeBegin("completed", "e1", "e2", false))
        assertFalse(StatsEndReason.shouldResumeBegin("completed", "e1", "e1", true))
        assertFalse(StatsEndReason.shouldResumeBegin("sleep_stop", "", "", false))
    }

    @Test
    fun forwardSeekThreshold() {
        assertFalse(StatsEndReason.forwardSeekExceeds(10_000L, 100_000L))
        assertTrue(StatsEndReason.forwardSeekExceeds(10_001L, 100_000L))
        assertFalse(StatsEndReason.forwardSeekExceeds(99_000L, 0L))
    }
}
