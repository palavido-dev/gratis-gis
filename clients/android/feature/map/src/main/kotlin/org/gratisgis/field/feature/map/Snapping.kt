// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonObject
import kotlin.math.hypot

/**
 * Snapping the placement pin to what is drawn on the map, the way the
 * web field app does (`lib/map-snap.ts`): the nearest vertex within a
 * pixel radius wins; failing that, the nearest point on an edge.
 * Geometry comes from the features MapLibre has rendered, so the snap
 * is exact to the screen pixel, not to the stored double.
 */
object Snapping {

  /** Pixel radius (in dp) within which the pin snaps; the web uses 12. */
  const val RADIUS_DP = 12f

  /** The vertices and edges of one rendered feature, in lon/lat. */
  data class Shape(val vertices: List<LatLon>, val edges: List<Pair<LatLon, LatLon>>)

  /** Decimal places a placed or snapped coordinate is rounded to, as the web's DRAW_COORD_PRECISION. */
  const val COORD_PRECISION = 9

  /** [v] rounded to [COORD_PRECISION] places, so a vertex snapped back onto another is the same coordinate. */
  fun round(v: LatLon): LatLon {
    val f = Math.pow(10.0, COORD_PRECISION.toDouble())
    return LatLon(Math.round(v.lat * f) / f, Math.round(v.lon * f) / f)
  }

  /**
   * What the pin can snap to on a line or polygon still being drawn: every vertex but the last, and
   * every edge but the last one. The pin sits on the last vertex right after it is added, and a
   * repeat vertex adds nothing. Null when there is nothing to snap to yet.
   */
  fun drawingShape(vertices: List<LatLon>): Shape? {
    val earlier = vertices.dropLast(1)
    if (earlier.isEmpty()) return null
    val edges = (1 until earlier.size).map { earlier[it - 1] to earlier[it] }
    return Shape(earlier, edges)
  }

  enum class Kind { Vertex, Edge }

  data class Hit(val position: LatLon, val kind: Kind)

  /** The parts of every geometry in [geometryJson] (a GeoJSON geometry or a Feature holding one). */
  fun shapeOf(geometryJson: String): Shape? {
    val root = runCatching { Json.parseToJsonElement(geometryJson).jsonObject }.getOrNull() ?: return null
    val g = (root["geometry"] as? JsonObject) ?: root
    val vertices = ArrayList<LatLon>()
    val edges = ArrayList<Pair<LatLon, LatLon>>()
    collect(g, vertices, edges)
    return if (vertices.isEmpty()) null else Shape(vertices, edges)
  }

  private fun collect(g: JsonObject, vertices: MutableList<LatLon>, edges: MutableList<Pair<LatLon, LatLon>>) {
    fun pos(e: JsonElement): LatLon? {
      val a = e as? JsonArray ?: return null
      val lon = (a.getOrNull(0) as? JsonPrimitive)?.doubleOrNull ?: return null
      val lat = (a.getOrNull(1) as? JsonPrimitive)?.doubleOrNull ?: return null
      return LatLon(lat, lon)
    }
    fun path(e: JsonElement) {
      val pts = (e as? JsonArray)?.mapNotNull(::pos).orEmpty()
      vertices += pts
      for (i in 1 until pts.size) edges += pts[i - 1] to pts[i]
    }
    val c = g["coordinates"]
    when ((g["type"] as? JsonPrimitive)?.contentOrNull) {
      "Point" -> c?.let(::pos)?.let { vertices += it }
      "MultiPoint" -> (c as? JsonArray)?.mapNotNull(::pos)?.let { vertices += it }
      "LineString" -> c?.let(::path)
      "MultiLineString", "Polygon" -> (c as? JsonArray)?.forEach(::path)
      "MultiPolygon" -> (c as? JsonArray)?.forEach { poly -> (poly as? JsonArray)?.forEach(::path) }
      "GeometryCollection" -> (g["geometries"] as? JsonArray)?.forEach { (it as? JsonObject)?.let { o -> collect(o, vertices, edges) } }
    }
  }

  /**
   * Where a pin at screen point ([x], [y]) snaps among [shapes], or null
   * when nothing is within [radiusPx]. [project] and [unproject] convert
   * between lon/lat and screen pixels.
   */
  fun nearest(
    x: Float,
    y: Float,
    shapes: List<Shape>,
    radiusPx: Float,
    project: (LatLon) -> Pair<Float, Float>,
    unproject: (Float, Float) -> LatLon,
  ): Hit? {
    var best: LatLon? = null
    var bestD = radiusPx.toDouble()
    for (s in shapes) for (v in s.vertices) {
      val (px, py) = project(v)
      val d = hypot((px - x).toDouble(), (py - y).toDouble())
      if (d <= bestD) {
        bestD = d
        best = v
      }
    }
    best?.let { return Hit(it, Kind.Vertex) }

    var bestEdge: Pair<Float, Float>? = null
    bestD = radiusPx.toDouble()
    for (s in shapes) for ((a, b) in s.edges) {
      val (ax, ay) = project(a)
      val (bx, by) = project(b)
      val dx = bx - ax
      val dy = by - ay
      val len2 = dx * dx + dy * dy
      val t = if (len2 == 0f) 0f else (((x - ax) * dx + (y - ay) * dy) / len2).coerceIn(0f, 1f)
      val qx = ax + t * dx
      val qy = ay + t * dy
      val d = hypot((qx - x).toDouble(), (qy - y).toDouble())
      if (d <= bestD) {
        bestD = d
        bestEdge = qx to qy
      }
    }
    return bestEdge?.let { Hit(unproject(it.first, it.second), Kind.Edge) }
  }
}
