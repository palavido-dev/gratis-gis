// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import org.junit.Assert.assertEquals
import org.junit.Test

class SendModeTest {
  @Test fun knownChoicesSurvive() {
    SendMode.choices.forEach { assertEquals(it, SendMode.clean(it)) }
  }

  @Test fun unknownValuesSendImmediately() {
    assertEquals(SendMode.IMMEDIATE, SendMode.clean(7))
    assertEquals(SendMode.IMMEDIATE, SendMode.clean(-5))
  }

  @Test fun onlyIntervalsDelay() {
    assertEquals(0L, SendMode.delayMinutes(SendMode.IMMEDIATE))
    assertEquals(0L, SendMode.delayMinutes(SendMode.MANUAL))
    assertEquals(15L, SendMode.delayMinutes(15))
  }
}
