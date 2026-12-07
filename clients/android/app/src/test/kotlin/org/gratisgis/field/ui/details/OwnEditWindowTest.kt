// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant

class OwnEditWindowTest {
  private fun obj(text: String) = Json.parseToJsonElement(text).jsonObject
  private val now = Instant.parse("2026-12-10T00:00:00Z")

  @Test
  fun thereIsNoLimitUnlessTheCollectionSaysOtherwise() {
    assertEquals(OwnEditWindow.UNLIMITED, OwnEditWindow.windowOf(obj("{}")))
    assertEquals("P7D", OwnEditWindow.windowOf(obj("""{"ownEditWindow":"P7D"}""")))
    assertNull(OwnEditWindow.windowOf(obj("""{"ownEditWindow":null}""")))
    assertEquals(OwnEditWindow.UNLIMITED, OwnEditWindow.windowOf(obj("""{"ownEditWindow":"soon"}""")))
    assertEquals(EditWindow.Unlimited, OwnEditWindow.of(obj("""{"_created_at":"2020-01-01T00:00:00Z"}"""), OwnEditWindow.UNLIMITED, true, now))
  }

  @Test
  fun aMarkOfZeroIsClosedAndStaysClosed() {
    val p = obj("""{"_edit_window_remaining_ms":0,"_created_at":"2026-12-09T00:00:00Z"}""")
    assertEquals(EditWindow.Closed, OwnEditWindow.of(p, "P30D", false, now))
  }

  @Test
  fun aMarkedFeatureCountsDownFromItsCreationTime() {
    val p = obj("""{"_edit_window_remaining_ms":99999,"_created_at":"2026-12-09T00:00:00Z"}""")
    assertEquals(EditWindow.Open(6 * 86_400_000L), OwnEditWindow.of(p, "P7D", false, now))
  }

  @Test
  fun aWindowThatRanOutSinceTheReadIsClosed() {
    val p = obj("""{"_edit_window_remaining_ms":1000,"_created_at":"2026-11-01T00:00:00Z"}""")
    assertEquals(EditWindow.Closed, OwnEditWindow.of(p, "P7D", false, now))
  }

  @Test
  fun withoutAMarkOrAnOwnRowsLayerNothingLimitsEditing() {
    val p = obj("""{"_created_at":"2026-01-01T00:00:00Z"}""")
    assertEquals(EditWindow.Unlimited, OwnEditWindow.of(p, "P7D", false, now))
  }

  @Test
  fun anOwnRowsLayerUsesTheCreationTimeTheDeltaCarries() {
    val p = obj("""{"_created_at":"2026-12-09T12:00:00Z"}""")
    assertEquals(EditWindow.Open(12 * 3_600_000L), OwnEditWindow.of(p, "P1D", true, now))
    assertEquals(EditWindow.Closed, OwnEditWindow.of(p, null, true, now))
  }

  @Test
  fun anOwnRowsLayerClosesSomebodyElsesRecordsAndRecordsWithNoCreationTime() {
    val theirs = obj("""{"_created_by":"u2","_created_at":"2026-12-09T12:00:00Z"}""")
    assertEquals(EditWindow.Closed, OwnEditWindow.of(theirs, "P7D", true, now, userId = "u1"))
    val mine = obj("""{"_created_by":"u1","_created_at":"2026-12-09T12:00:00Z"}""")
    assertEquals(EditWindow.Open(6 * 86_400_000L + 12 * 3_600_000L), OwnEditWindow.of(mine, "P7D", true, now, userId = "u1"))
    assertEquals(EditWindow.Closed, OwnEditWindow.of(obj("{}"), "P7D", true, now, userId = "u1"))
  }

  @Test
  fun aLimitedFeatureWithNoCreationTimeIsLeftToTheServer() {
    assertEquals(EditWindow.Unlimited, OwnEditWindow.of(obj("""{"_edit_window_remaining_ms":5}"""), "P7D", false, now))
  }

  @Test
  fun monthsClampToTheEndOfAShortMonth() {
    assertEquals(Instant.parse("2027-02-28T00:00:00Z"), OwnEditWindow.end(Instant.parse("2027-01-31T00:00:00Z"), "P1M"))
  }
}
