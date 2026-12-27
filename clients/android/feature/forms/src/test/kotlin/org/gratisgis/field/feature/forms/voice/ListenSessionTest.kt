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
  fun aPhoneThatRefusesSegmentingFallsBackToOneStartPerPhrase() {
    val s = ListenSession().apply { begin(true, 0) }
    assertTrue(s.refusedSegmenting(error = 5, now = 300))
    s.begin(canSegment = true, now = 400)
    assertFalse("the request is left out from now on", s.asked)
  }

  @Test
  fun aQuietStretchOrALateErrorIsNotARefusal() {
    val quiet = ListenSession().apply { begin(true, 0) }
    assertFalse(quiet.refusedSegmenting(error = 7, now = 300))
    assertFalse(quiet.refusedSegmenting(error = 6, now = 300))
    val late = ListenSession().apply { begin(true, 0) }
    assertFalse(late.refusedSegmenting(error = 5, now = 60_000))
    val afterPhrases = ListenSession().apply { begin(true, 0) }
    afterPhrases.segment()
    assertFalse(afterPhrases.refusedSegmenting(error = 5, now = 300))
  }
}
