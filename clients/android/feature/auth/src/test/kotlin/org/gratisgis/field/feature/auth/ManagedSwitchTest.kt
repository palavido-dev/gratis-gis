// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Test

class ManagedSwitchTest {
  @Test
  fun nothingUnsentSwitchesAtOnce() = runTest {
    var switched = 0
    val state = ManagedSwitch({ 0 }, { error("nothing to send") }, { switched++ }).apply()
    assertEquals(ManagedSwitch.State.Switched, state)
    assertEquals(1, switched)
  }

  @Test
  fun unsentWorkHoldsTheSwitchAndSaysHowMuch() = runTest {
    var switched = 0
    val state = ManagedSwitch({ 3 }, {}, { switched++ }).apply()
    assertEquals(ManagedSwitch.State.Held(3, unreachable = false), state)
    assertEquals("the session and the work are kept", 0, switched)
  }

  @Test
  fun sendNowSwitchesOnceTheOutboxIsEmpty() = runTest {
    var left = 3
    var switched = 0
    val ms = ManagedSwitch({ left }, { left = 0 }, { switched++ })
    ms.apply()
    assertEquals(ManagedSwitch.State.Switched, ms.sendAndRetry())
    assertEquals(1, switched)
  }

  @Test
  fun anUnreachablePortalKeepsTheSessionAndTheWork() = runTest {
    var switched = 0
    val ms = ManagedSwitch({ 3 }, { throw java.io.IOException("no route") }, { switched++ })
    ms.apply()
    assertEquals(ManagedSwitch.State.Held(3, unreachable = true), ms.sendAndRetry())
    assertEquals(0, switched)
  }

  @Test
  fun aPartialSendStaysHeld() = runTest {
    var left = 3
    var switched = 0
    val ms = ManagedSwitch({ left }, { left = 1 }, { switched++ })
    assertEquals(ManagedSwitch.State.Held(1, unreachable = true), ms.sendAndRetry())
    assertEquals(0, switched)
  }
}
