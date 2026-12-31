// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TrackOwnershipTest {
  @Test
  fun theSamePersonSigningInAgainKeepsTheRecording() {
    assertFalse(TrackOwnership.endsFor("u1", "u1"))
  }

  @Test
  fun anotherPersonSigningInEndsIt() {
    assertTrue(TrackOwnership.endsFor("u1", "u2"))
  }

  @Test
  fun noRecordingMeansNothingToEnd() {
    assertFalse(TrackOwnership.endsFor(null, "u2"))
  }

  @Test
  fun theClearEndsOnlyTheClearedAccountsRecording() {
    assertTrue(TrackOwnership.endsForClear("u1", "u1"))
    assertFalse(TrackOwnership.endsForClear("u2", "u1"))
    assertFalse(TrackOwnership.endsForClear(null, "u1"))
  }
}
