// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class CameraMemoryTest {
  @Test fun aFramedViewIsUsable() = assertTrue(isUsableView(SavedView(38.4, -78.9, 14.0, 20.0)))

  @Test fun theWorldViewIsNotAPlace() = assertFalse(isUsableView(SavedView(0.0, 0.0, 1.0, 0.0)))

  @Test fun impossibleViewsAreIgnored() {
    assertFalse(isUsableView(SavedView(95.0, 0.0, 10.0, 0.0)))
    assertFalse(isUsableView(SavedView(0.0, 200.0, 10.0, 0.0)))
    assertFalse(isUsableView(SavedView(Double.NaN, 0.0, 10.0, 0.0)))
  }

  @Test fun decodesWhatItEncodes() =
    assertEquals(SavedView(38.4, -78.9, 14.0, 20.0), decodeView("38.4,-78.9,14.0,20.0".split(',')))

  @Test fun garbageDecodesToNothing() {
    assertNull(decodeView("a,b,c,d".split(',')))
    assertNull(decodeView("1,2,3".split(',')))
    assertNull(decodeView("0,0,0.5,0".split(',')))
  }
}
