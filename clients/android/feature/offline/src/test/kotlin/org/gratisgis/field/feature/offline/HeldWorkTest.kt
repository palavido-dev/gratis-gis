// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import org.gratisgis.field.core.database.AccountScope
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class HeldWorkTest {
  private fun held(user: String, portal: String = "p", edits: Int = 1) =
    HeldWork(user, portal, "gis.example.org", sinceMs = 1_000L, edits = edits, drafts = 0, photos = 0, clearUnsent = false)

  @Test
  fun aSecondRevokedAccountDoesNotReplaceTheFirst() {
    val list = HeldWork.replace(HeldWork.replace(emptyList(), held("u1")), held("u2"))
    assertEquals(listOf("u1", "u2"), list.map { it.userId })
  }

  @Test
  fun theSameAccountIsReplacedNotDuplicated() {
    val list = HeldWork.replace(HeldWork.replace(emptyList(), held("u1", edits = 1)), held("u1", edits = 5))
    assertEquals(1, list.size)
    assertEquals(5, list.single().edits)
  }

  @Test
  fun oneAccountComesBackWithoutTouchingTheOther() {
    val list = HeldWork.replace(HeldWork.replace(emptyList(), held("u1")), held("u2"))
    assertEquals(listOf("u2"), HeldWork.without(list, AccountScope("u1", "p")).map { it.userId })
  }

  @Test
  fun theListSurvivesBeingSavedAndRead() {
    val list = listOf(held("u1"), held("u2", "q"))
    assertEquals(list, HeldWork.decodeAll(HeldWork.encodeAll(list)))
    assertEquals(emptyList<HeldWork>(), HeldWork.decodeAll(null))
    assertEquals(emptyList<HeldWork>(), HeldWork.decodeAll("not json"))
  }

  @Test
  fun theClearingMarkerSurvivesBeingSavedAndRead() {
    val m = ClearingMarker("u1", "p", "gis.example.org", 5L, true)
    assertEquals(m, ClearingMarker.decode(m.encode()))
    assertEquals(AccountScope("u1", "p"), m.scope)
    assertNull(ClearingMarker.decode(null))
  }

  @Test
  fun clearingMarkersAreAListOneToAnAccountAndAnOldSingleMarkerIsStillRead() {
    val a = ClearingMarker("a", "p", "h", 5L, false)
    val b = ClearingMarker("b", "p", "h", 6L, false)
    val a2 = ClearingMarker("a", "p", "h", 9L, true)
    var list = ClearingMarker.add(ClearingMarker.add(emptyList(), a), b)
    assertEquals(listOf(a, b), list)
    assertEquals("the same account again replaces its marker", listOf(b, a2), ClearingMarker.add(list, a2))
    list = ClearingMarker.drop(list, a)
    assertEquals("finishing A leaves B", listOf(b), list)
    assertEquals(list, ClearingMarker.decodeAll(ClearingMarker.encodeAll(list)))
    assertNull(ClearingMarker.encodeAll(emptyList()))
    // A marker saved by an older version is one object, not a list.
    assertEquals(listOf(a), ClearingMarker.decodeAll(a.encode()))
    assertEquals(emptyList<ClearingMarker>(), ClearingMarker.decodeAll(null))
  }
}
