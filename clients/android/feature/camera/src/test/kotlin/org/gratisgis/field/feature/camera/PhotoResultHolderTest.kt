// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PhotoResultHolderTest {
  @Test
  fun addsInOrderAndIgnoresDuplicates() {
    val h = InMemoryPhotoResultHolder()
    h.add("q1", "a")
    h.add("q1", "b")
    h.add("q1", "a")
    h.add("q2", "c")
    assertEquals(listOf("a", "b"), h.photos.value["q1"])
    assertEquals(listOf("c"), h.photos.value["q2"])
  }

  @Test
  fun removeDropsTheKeyWhenLastPhotoGoes() {
    val h = InMemoryPhotoResultHolder()
    h.add("q1", "a")
    h.remove("q1", "a")
    h.remove("q1", "zzz")
    assertTrue(h.photos.value.isEmpty())
  }

  @Test
  fun setReplacesAndClearForgets() {
    val h = InMemoryPhotoResultHolder()
    h.add("q1", "a")
    h.set("q1", listOf("x", "y", "x"))
    assertEquals(listOf("x", "y"), h.photos.value["q1"])
    h.clear("q1")
    assertTrue(h.photos.value.isEmpty())
  }

  @Test
  fun aShotIsAddedOnlyWhileItsRecordIsTheOpenOne() {
    val h = InMemoryPhotoResultHolder()
    val a = h.shotStarted("rec-a")
    h.openRecord("rec-b")
    assertTrue("another record's form is open", !h.addIfOpen(a, "rec-a", "q1", "x"))
    assertTrue(h.photos.value.isEmpty())
    h.openRecord("rec-a")
    assertTrue(h.addIfOpen(a, "rec-a", "q1", "x"))
    assertEquals(listOf("x"), h.photos.value["q1"])
    h.shotEnded("rec-a", a)
    assertEquals(0, h.pendingShots("rec-a"))
  }

  @Test
  fun aShotTheFormGaveUpOnIsSealedAndLaterShotsAreNot() = kotlinx.coroutines.runBlocking {
    val h = InMemoryPhotoResultHolder()
    h.openRecord("rec-a")
    val slow = h.shotStarted("rec-a")
    assertEquals(1, h.pendingShots("rec-a"))
    assertTrue("the wait ran out", !h.awaitShots("rec-a", 20))
    // The record is still open while it is sent, yet this shot may no longer go in.
    assertTrue(!h.addIfOpen(slow, "rec-a", "q1", "late"))
    assertTrue(h.photos.value.isEmpty())
    h.shotEnded("rec-a", slow)
    // A shot taken afterwards, if the form stayed open, is not sealed.
    val next = h.shotStarted("rec-a")
    assertTrue(h.addIfOpen(next, "rec-a", "q1", "fresh"))
    h.shotEnded("rec-a", next)
    assertTrue("nothing is pending", h.awaitShots("rec-a", 20))
  }
}
