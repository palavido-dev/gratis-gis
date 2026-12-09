// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test

class SnappingTest {
  // One degree is 100 px on both axes, so screen maths stays easy to read.
  private val project = { p: LatLon -> (p.lon * 100).toFloat() to (-p.lat * 100).toFloat() }
  private val unproject = { x: Float, y: Float -> LatLon(-y / 100.0, x / 100.0) }

  private fun shape(json: String): Snapping.Shape {
    val s = Snapping.shapeOf(json)
    assertNotNull(s)
    return s!!
  }

  @Test fun pointFeatureIsAVertex() {
    val s = shape("""{"type":"Feature","geometry":{"type":"Point","coordinates":[1.0,2.0]},"properties":{}}""")
    assertEquals(listOf(LatLon(2.0, 1.0)), s.vertices)
    assertEquals(0, s.edges.size)
  }

  @Test fun polygonRingGivesEdgesAndMultiPartsAreFlattened() {
    val poly = shape("""{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,0]]]}""")
    assertEquals(3, poly.edges.size)
    val multi = shape("""{"type":"MultiLineString","coordinates":[[[0,0],[1,0]],[[5,5],[6,5]]]}""")
    assertEquals(4, multi.vertices.size)
    assertEquals(2, multi.edges.size)
    val mp = shape("""{"type":"MultiPolygon","coordinates":[[[[0,0],[1,0],[1,1],[0,0]]],[[[5,5],[6,5],[6,6],[5,5]]]]}""")
    assertEquals(6, mp.edges.size)
  }

  @Test fun garbageIsNull() {
    assertNull(Snapping.shapeOf("not json"))
    assertNull(Snapping.shapeOf("""{"type":"Point","coordinates":[]}"""))
  }

  @Test fun aVertexWithinTheRadiusWinsOverACloserEdge() {
    val line = shape("""{"type":"LineString","coordinates":[[0,0],[1,0]]}""")
    // Cursor at (95, 1) px: 5 px from the vertex (1,0) at (100,0), 1 px from the edge.
    val hit = Snapping.nearest(95f, 1f, listOf(line), 12f, project, unproject)
    assertEquals(Snapping.Kind.Vertex, hit?.kind)
    assertEquals(LatLon(0.0, 1.0), hit?.position)
  }

  @Test fun anEdgeIsUsedWhenNoVertexIsClose() {
    val line = shape("""{"type":"LineString","coordinates":[[0,0],[1,0]]}""")
    val hit = Snapping.nearest(50f, 6f, listOf(line), 12f, project, unproject)
    assertEquals(Snapping.Kind.Edge, hit?.kind)
    assertEquals(0.0, hit!!.position.lat, 1e-6)
    assertEquals(0.5, hit.position.lon, 1e-6)
  }

  @Test fun nothingWithinTheRadiusIsNull() {
    val line = shape("""{"type":"LineString","coordinates":[[0,0],[1,0]]}""")
    assertNull(Snapping.nearest(50f, 40f, listOf(line), 12f, project, unproject))
    assertNull(Snapping.nearest(0f, 0f, emptyList(), 12f, project, unproject))
  }

  @Test fun theNearestOfTwoVerticesWins() {
    val a = shape("""{"type":"Point","coordinates":[0,0]}""")
    val b = shape("""{"type":"Point","coordinates":[0.05,0]}""")
    val hit = Snapping.nearest(4f, 0f, listOf(a, b), 12f, project, unproject)
    assertEquals(LatLon(0.0, 0.05), hit?.position)
  }

  @Test fun edgeEndsAreClamped() {
    val line = shape("""{"type":"LineString","coordinates":[[0,0],[1,0]]}""")
    // Past the end, beyond any vertex radius from (100,0) only if far; here 10 px past is within vertex radius.
    val hit = Snapping.nearest(110f, 0f, listOf(line), 12f, project, unproject)
    assertEquals(Snapping.Kind.Vertex, hit?.kind)
  }

  @Test fun drawingShapeSkipsTheLastVertexAndLastEdge() {
    val v = listOf(LatLon(0.0, 0.0), LatLon(0.0, 1.0), LatLon(1.0, 1.0), LatLon(1.0, 0.0))
    val s = Snapping.drawingShape(v)!!
    assertEquals(v.dropLast(1), s.vertices)
    assertEquals(listOf(v[0] to v[1], v[1] to v[2]), s.edges)
    assertNull(Snapping.drawingShape(emptyList()))
    assertNull(Snapping.drawingShape(listOf(LatLon(0.0, 0.0))))
    assertEquals(0, Snapping.drawingShape(listOf(LatLon(0.0, 0.0), LatLon(1.0, 1.0)))!!.edges.size)
  }

  @Test fun aPolygonClosesOnItsFirstVertex() {
    val v = listOf(LatLon(0.0, 0.0), LatLon(0.0, 1.0), LatLon(1.0, 1.0), LatLon(1.0, 0.0))
    val hit = Snapping.nearest(1f, -1f, listOf(Snapping.drawingShape(v)!!), 12f, project, unproject)
    assertEquals(Snapping.Hit(v[0], Snapping.Kind.Vertex), hit)
  }

  @Test fun roundingIsNineDecimals() {
    assertEquals(LatLon(1.123456789, -2.987654321), Snapping.round(LatLon(1.1234567891234, -2.9876543209876)))
  }
}
