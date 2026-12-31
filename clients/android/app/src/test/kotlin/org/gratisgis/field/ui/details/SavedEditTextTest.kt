// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SavedEditTextTest {
  @Test
  fun aShortEditIsKeptInSavedStateAsItIs() {
    assertEquals("{\"a\":1}", SavedEditText.of("{\"a\":1}"))
    assertEquals("x".repeat(SavedEditText.MAX_CHARS), SavedEditText.of("x".repeat(SavedEditText.MAX_CHARS)))
  }

  @Test
  fun aLongEditLeavesOnlyTheMarkerAndNoEditLeavesNothing() {
    assertEquals(SavedEditText.IN_DATABASE, SavedEditText.of("x".repeat(SavedEditText.MAX_CHARS + 1)))
    assertNull(SavedEditText.of(null))
  }
}
