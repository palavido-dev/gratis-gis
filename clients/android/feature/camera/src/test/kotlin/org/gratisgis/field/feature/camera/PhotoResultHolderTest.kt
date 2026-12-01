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
}
