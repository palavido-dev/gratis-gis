// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LatLon
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VertexEditTest {
  private fun geo(s: String): JsonObject = Json.parseToJsonElement(s).jsonObject

  private val line = geo("""{"type":"LineString","coordinates":[[10,20],[10.001,20],[10.002,20.001]]}""")
  private val polygon = geo("""{"type":"Polygon","coordinates":[[[0,0],[0,1],[1,1],[1,0],[0,0]]]}""")

  @Test
  fun aPointStartsWithItsOnlyVertexPicked() {
    val e = VertexEdit.of(geo("""{"type":"Point","coordinates":[10,20,5]}"""))!!
    assertEquals(GeometryKind.Point, e.kind)
    assertEquals(0, e.selected)
    assertEquals(listOf(LatLon(20.0, 10.0)), e.vertices)
  }

  @Test
  fun aPolygonRingIsHeldOpenAndClosedAgainOnTheWayOut() {
    val e = VertexEdit.of(polygon)!!
    assertEquals(4, e.vertices.size)
    val ring = e.toGeoJson()!!.getValue("coordinates").toString()
    assertEquals("[[[0.0,0.0],[0.0,1.0],[1.0,1.0],[1.0,0.0],[0.0,0.0]]]", ring)
  }

  @Test
  fun multiPartShapesAndPolygonsWithHolesAreNotEdited() {
    assertNull(VertexEdit.of(geo("""{"type":"MultiPoint","coordinates":[[1,2]]}""")))
    assertNull(
      VertexEdit.of(
        geo("""{"type":"Polygon","coordinates":[[[0,0],[0,9],[9,9],[0,0]],[[1,1],[1,2],[2,2],[1,1]]]}"""),
      ),
    )
    assertNull(VertexEdit.of(null))
  }

  @Test
  fun theNearestVertexIsPickedByGroundDistance() {
    val e = VertexEdit.of(line)!!
    assertEquals(2, e.nearestTo(LatLon(20.0011, 10.0021)))
    assertEquals(0, e.nearestTo(LatLon(20.0, 9.9999)))
  }

  @Test
  fun movingChangesOnlyThePickedVertexAndCanBeUndone() {
    val e = VertexEdit.of(line)!!
    assertEquals(e, e.moveSelectedTo(LatLon(1.0, 2.0)))
    val moved = e.select(1).moveSelectedTo(LatLon(21.0, 11.0))
    assertEquals(LatLon(21.0, 11.0), moved.vertices[1])
    assertEquals(e.vertices[0], moved.vertices[0])
    assertTrue(moved.changed)
    assertFalse(moved.reset().changed)
  }

  @Test
  fun anOutOfRangePickIsIgnored() {
    assertNull(VertexEdit.of(line)!!.select(9).selected)
  }
}
