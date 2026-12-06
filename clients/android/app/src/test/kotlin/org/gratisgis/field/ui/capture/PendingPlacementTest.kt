// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.capture

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class PendingPlacementTest {
  private fun line(points: Int) = buildJsonObject {
    put("type", "LineString")
    put("coordinates", JsonArray((0 until points).map { JsonArray(listOf(JsonPrimitive(-75.0 + it * 1e-5), JsonPrimitive(40.0 + it * 1e-5))) }))
  }

  private fun placement(geometry: JsonObject) =
    PendingPlacement(id = "d1", collectionId = "c", dataLayerId = "dl", layerKey = "lines", geometry = geometry, fix = null, openId = "o1")

  @Test
  fun aSmallShapeRidesInSavedState() {
    val p = placement(line(50))
    assertEquals(p, PendingPlacement.fromJson(p.toJson()))
  }

  @Test
  fun aLargeShapeStaysInTheDraftAndSavedStateIsSmall() {
    val p = placement(line(5_000))
    val text = p.toJson()
    assertTrue("saved state stays far below the Binder limit (${text.length})", text.length < 2_000)
    val back = PendingPlacement.fromJson(text)!!
    assertEquals("d1", back.id)
    assertEquals("within the run the shape is held in memory", p.geometry, back.geometry)
    // After a kill nothing is held: the shape comes from the draft the form wrote when it opened.
    PendingPlacement.release("d1")
    assertTrue(PendingPlacement.fromJson(text)!!.geometry.isEmpty())
    assertEquals(Json.parseToJsonElement(text).let { (it as JsonObject)["openId"] }, JsonPrimitive("o1"))
  }
}
