// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import java.io.File
import org.gratisgis.field.feature.map.LatLon
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class ShapeDraftStoreTest {
  @get:Rule val tmp = TemporaryFolder()

  private val points = listOf(LatLon(40.0, -100.0), LatLon(40.001, -100.0), LatLon(40.001, -99.999))

  private fun file(owner: String? = "u@p") = ShapeDraftFile.forScope(tmp.root, "new-abc", { owner })

  @Test
  fun drawingsSavedBeforeTheAppWasKilledComeBack() {
    val first = ShapeDraftStore()
    first.attach(file())
    first.hold("walk", points)
    first.flush()
    val reopened = ShapeDraftStore()
    reopened.attach(file())
    assertEquals(points, reopened.get("walk"))
    assertEquals(setOf("walk"), reopened.keys.value)
  }

  @Test
  fun anotherAccountNeverSeesTheDrawing() {
    val first = ShapeDraftStore()
    first.attach(file("u@p"))
    first.hold("walk", points)
    first.flush()
    val other = ShapeDraftStore()
    other.attach(file("someone-else@p"))
    assertNull(other.get("walk"))
  }

  @Test
  fun aFinishedShapeLeavesNothingBehind() {
    val s = ShapeDraftStore()
    s.attach(file())
    s.hold("walk", points)
    s.flush()
    assertTrue(File(tmp.root, "new-abc.json").isFile)
    s.hold("walk", null)
    s.flush()
    assertFalse(File(tmp.root, "new-abc.json").exists())
  }

  @Test
  fun discardingDeletesTheSavedCopy() {
    val s = ShapeDraftStore()
    s.attach(file())
    s.hold("walk", points)
    s.flush()
    s.discard()
    assertFalse(File(tmp.root, "new-abc.json").exists())
    assertTrue(s.keys.value.isEmpty())
  }

  @Test
  fun aDamagedFileIsIgnored() {
    File(tmp.root, "new-abc.json").writeText("{ not json")
    val s = ShapeDraftStore()
    s.attach(file())
    assertTrue(s.keys.value.isEmpty())
  }
}
