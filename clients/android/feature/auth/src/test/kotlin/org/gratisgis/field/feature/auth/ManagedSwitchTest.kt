// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

class ManagedSwitchTest {
  private class Box(var waiting: Int, var drafts: Int = 0, var switched: Int = 0)

  private fun make(b: Box, send: suspend () -> SendResult = { SendResult.Sent }) =
    ManagedSwitch({ UnsentCounts(b.waiting, b.drafts) }, send, { b.switched++ })

  @Test
  fun nothingUnsentSwitchesAtOnce() = runTest {
    val b = Box(0)
    assertEquals(ManagedSwitch.State.Switched, make(b) { error("nothing to send") }.apply())
    assertEquals(1, b.switched)
  }

  @Test
  fun unsentWorkHoldsTheSwitchAndSaysWhatIsWaiting() = runTest {
    val b = Box(3, 1)
    assertEquals(ManagedSwitch.State.Held(UnsentCounts(3, 1), unreachable = false, needsSignIn = false), make(b).apply())
    assertEquals("the session and the work are kept", 0, b.switched)
  }

  @Test
  fun sendNowSwitchesOnceTheOutboxIsEmpty() = runTest {
    val b = Box(3)
    val ms = make(b) { b.waiting = 0; SendResult.Sent }
    ms.apply()
    assertEquals(ManagedSwitch.State.Switched, ms.sendAndRetry())
    assertEquals(1, b.switched)
  }

  @Test
  fun anUnreachablePortalKeepsTheSessionAndTheWork() = runTest {
    val b = Box(3)
    val ms = make(b) { throw java.io.IOException("no route") }
    assertEquals(ManagedSwitch.State.Held(UnsentCounts(3, 0), unreachable = true, needsSignIn = false), ms.sendAndRetry())
    assertEquals(0, b.switched)
  }

  @Test
  fun anExpiredSignInOffersSigningInAgain() = runTest {
    val b = Box(3)
    val ms = make(b) { SendResult.NeedsSignIn }
    assertEquals(ManagedSwitch.State.Held(UnsentCounts(3, 0), unreachable = false, needsSignIn = true), ms.sendAndRetry())
    assertEquals(0, b.switched)
  }

  @Test
  fun aDraftOnlyPhoneIsNotTrapped() = runTest {
    // Send now cannot send a draft, so the hold must have a way out: switching anyway.
    val b = Box(0, 1)
    val ms = make(b)
    assertEquals(ManagedSwitch.State.Held(UnsentCounts(0, 1), unreachable = false, needsSignIn = false), ms.apply())
    assertEquals(0, b.switched)
    assertEquals(ManagedSwitch.State.Switched, ms.switchAnyway())
    assertEquals(1, b.switched)
  }

  @Test
  fun aRecordTheServerKeepsRefusingIsNotATrapEither() = runTest {
    val b = Box(1)
    val ms = make(b) { SendResult.Sent }
    assertEquals(ManagedSwitch.State.Held(UnsentCounts(1, 0), unreachable = false, needsSignIn = false), ms.sendAndRetry())
    assertEquals(ManagedSwitch.State.Switched, ms.switchAnyway())
  }

  @Test
  fun lookingAgainSwitchesWhenTheWorkIsGone() = runTest {
    val b = Box(0, 1)
    val ms = make(b)
    ms.apply()
    b.drafts = 0
    assertEquals(ManagedSwitch.State.Switched, ms.apply())
  }
}
