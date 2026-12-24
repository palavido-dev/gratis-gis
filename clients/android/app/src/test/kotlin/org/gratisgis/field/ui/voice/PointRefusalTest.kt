// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.voice

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** A spoken "point" that cannot be taken is refused out loud, never dropped or doubled in silence. */
class PointRefusalTest {
  @Test
  fun aPointIsTakenWhenTheScreenIsOnAndNothingIsInProgress() {
    assertNull(pointRefusal(visible = true, busy = false, dropping = false))
  }

  @Test
  fun aSecondPointWhileTheLastIsStillBeingPlacedOrItsFormIsOpeningIsRefused() {
    val refusal = pointRefusal(visible = true, busy = false, dropping = true)
    assertEquals("the last point is not finished, say it again", refusal?.first)
    assertEquals("Last point not finished", refusal?.second)
  }

  @Test
  fun theScreenOffAndBusyAreStillRefusedFirst() {
    assertEquals("Screen is off", pointRefusal(visible = false, busy = true, dropping = true)?.second)
    assertEquals("Busy, say it again", pointRefusal(visible = true, busy = true, dropping = true)?.second)
  }

  @Test
  fun aPointCancelledBeforeAnyFormOpensIsOver() {
    assertTrue(pointIsOver(captureIdle = true, busy = false, averaging = false, formOpen = false))
  }

  @Test
  fun aPointStillBeingPlacedAveragedCheckedOrShownInAFormIsNotOver() {
    assertFalse(pointIsOver(captureIdle = false, busy = false, averaging = false, formOpen = false))
    assertFalse(pointIsOver(captureIdle = true, busy = true, averaging = false, formOpen = false))
    assertFalse(pointIsOver(captureIdle = true, busy = false, averaging = true, formOpen = false))
    assertFalse(pointIsOver(captureIdle = true, busy = false, averaging = false, formOpen = true))
  }
}
