// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** A fake recognizer is played into the session's rules: the three things that must hold when phrases arrive. */
class ListenSessionTest {
  /** What a recognizer that sends segments and then a whole-session result would make the loop do. */
  private fun handled(session: ListenSession, phrases: Int, wholeSessionResultToo: Boolean): Int {
    var handled = 0
    repeat(phrases) { session.segment(); handled++ }
    if (wholeSessionResultToo && session.deliverFinal()) handled++
    return handled
  }

  @Test
  fun aWholeSessionResultAfterSegmentsIsNotHandledAgain() {
    val s = ListenSession().apply { begin(canSegment = true, now = 0) }
    // One "point" as a segment, then the same words again in the final result: still one.
    assertEquals(1, handled(s, phrases = 1, wholeSessionResultToo = true))
  }

  @Test
  fun aPhoneThatIgnoresSegmentingStillGetsItsOnlyResult() {
    val s = ListenSession().apply { begin(canSegment = true, now = 0) }
    assertEquals(1, handled(s, phrases = 0, wholeSessionResultToo = true))
    assertFalse(s.segmented)
  }

  @Test
  fun segmentedIsOnlyTrueOnceAPhraseCameThroughAsASegment() {
    val s = ListenSession().apply { begin(canSegment = true, now = 0) }
    assertTrue(s.asked)
    assertFalse(s.segmented)
    s.segment()
    assertTrue(s.segmented)
  }

  @Test
  fun aNewSessionStartsFromNoSegments() {
    val s = ListenSession().apply { begin(true, 0) }
    s.segment()
    s.begin(true, 5_000)
    assertTrue(s.deliverFinal())
    assertFalse(s.segmented)
  }

  @Test
  fun hintsChangedWhileSpeakingWaitForThePhraseToEnd() {
    val s = ListenSession().apply { begin(true, 0) }
    s.speechBegan()
    assertFalse("restart now would cut the phrase", s.requestRefresh())
    // The phrase ends and arrives as a segment: now the restart is due.
    assertTrue(s.segment())
    // Only once.
    assertFalse(s.segment())
  }

  @Test
  fun hintsChangedWhileQuietRestartAtOnce() {
    val s = ListenSession().apply { begin(true, 0) }
    assertTrue(s.requestRefresh())
    s.speechBegan()
    s.speechEnded()
    assertTrue(s.requestRefresh())
  }

  @Test
  fun aPendingRefreshIsDroppedWhenTheSessionEnds() {
    val s = ListenSession().apply { begin(true, 0) }
    s.speechBegan()
    s.requestRefresh()
    s.ended()
    s.begin(true, 1_000)
    assertFalse(s.segment())
  }

  @Test
  fun hintsWaitingForAPhraseThatGetsNoResultRestartAfterItEnds() {
    val s = ListenSession().apply { begin(true, 0) }
    s.speechBegan()
    assertFalse(s.requestRefresh())
    // The phrase ends but nothing is understood, so no segment follows: the timer finds the restart still due, once.
    assertTrue(s.speechEnded())
    assertTrue(s.takePendingRefresh())
    assertFalse(s.takePendingRefresh())
  }

  @Test
  fun theTimerNeverCutsAPhraseThatStartedMeanwhile() {
    val s = ListenSession().apply { begin(true, 0) }
    s.speechBegan()
    s.requestRefresh()
    assertTrue(s.speechEnded())
    // The person says the next thing before the timer fires.
    s.speechBegan()
    assertFalse("not while someone is speaking", s.takePendingRefresh())
    // That phrase ends with no result: the restart is still waiting and is due after it.
    assertTrue(s.speechEnded())
    assertTrue(s.takePendingRefresh())
  }

  @Test
  fun theTimerDoesNothingWhenTheResultAlreadyRestarted() {
    val s = ListenSession().apply { begin(true, 0) }
    s.speechBegan()
    s.requestRefresh()
    assertTrue(s.speechEnded())
    assertTrue(s.segment())
    assertFalse("the segment restarted it already", s.takePendingRefresh())
  }

  @Test
  fun noTimerWhenNoHintsAreWaiting() {
    val s = ListenSession().apply { begin(true, 0) }
    s.speechBegan()
    assertFalse(s.speechEnded())
  }

  @Test
  fun segmentingIsOnlyLeftOutAfterTwoEarlyFailuresInARow() {
    val s = ListenSession().apply { begin(true, 0) }
    assertFalse(s.refusedSegmenting(error = 4, now = 300))
    s.begin(true, 400)
    assertTrue("still asked after one failure", s.asked)
    assertTrue(s.refusedSegmenting(error = 4, now = 700))
    s.begin(true, 800)
    assertFalse("left out from now on", s.asked)
  }

  @Test
  fun aPhraseBetweenTwoFailuresClearsTheCount() {
    val s = ListenSession().apply { begin(true, 0) }
    assertFalse(s.refusedSegmenting(error = 4, now = 300))
    s.begin(true, 400)
    s.segment()
    s.begin(true, 5_000)
    assertFalse(s.refusedSegmenting(error = 4, now = 5_300))
    assertTrue(s.asked)
  }

  @Test
  fun aBusyRecognizerOrATakenMicrophoneIsNotARefusal() {
    val s = ListenSession().apply { begin(true, 0) }
    for (error in listOf(8, 3, 5, 9, 12, 13, 6, 7)) {
      assertFalse("error $error", s.refusedSegmenting(error, now = 200))
      assertFalse("error $error", s.refusedSegmenting(error, now = 250))
    }
    s.begin(true, 300)
    assertTrue(s.asked)
  }

  @Test
  fun aLateErrorIsNotARefusal() {
    val s = ListenSession().apply { begin(true, 0) }
    assertFalse(s.refusedSegmenting(error = 4, now = 60_000))
    assertFalse(s.refusedSegmenting(error = 4, now = 61_000))
  }
}
