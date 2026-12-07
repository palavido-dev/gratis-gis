// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

import org.junit.Assert.assertEquals
import org.junit.Test

class BatteryReadingTest {

  @Test
  fun saysNothingAboveTwentyPercent() {
    assertEquals(BatteryLevel.Fine, BatteryReading(21, charging = false).level)
    assertEquals(BatteryLevel.Fine, BatteryReading(100, charging = false).level)
  }

  @Test
  fun warnsAtTwentyAndAlarmsAtTen() {
    assertEquals(BatteryLevel.Low, BatteryReading(20, charging = false).level)
    assertEquals(BatteryLevel.Low, BatteryReading(11, charging = false).level)
    assertEquals(BatteryLevel.Critical, BatteryReading(10, charging = false).level)
    assertEquals(BatteryLevel.Critical, BatteryReading(3, charging = false).level)
  }

  @Test
  fun saysNothingWhileCharging() {
    assertEquals(BatteryLevel.Fine, BatteryReading(8, charging = true).level)
  }
}
