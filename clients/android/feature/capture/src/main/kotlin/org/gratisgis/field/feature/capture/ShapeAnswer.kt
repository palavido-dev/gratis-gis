// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import java.util.Locale
import kotlin.math.round
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LatLon

/**
 * A path (geotrace) or an area (geoshape) answered on a form: the points the person put down, and the GeoJSON the answer
 * is made of. The same shape as the web form's answer (packages/form-schema map-answers.ts): a LineString, or a Polygon
 * with one ring that closes, coordinates rounded to seven decimals, at most [MAX_VERTICES] points.
 */
object ShapeAnswer {
  /** The most points a path or area holds (the portal refuses more). */
  const val MAX_VERTICES = 2000

  /** The shape a question type draws, or null for any other type. */
  fun kindOf(type: String): GeometryKind? = when (type) {
    "geotrace" -> GeometryKind.Line
    "geoshape" -> GeometryKind.Polygon
    else -> null
  }

  /** Points needed before there is an answer: a line needs 2, an area 3. */
  fun minVertices(kind: GeometryKind): Int = if (kind == GeometryKind.Polygon) 3 else 2

  /**
   * The points of a stored [answer] in order, a polygon without its closing point. Empty for nothing, for a shape of the
   * other kind, and for anything with a part this screen could not give back whole (a hole, several parts): the answer is
   * then left as it is and shown, never rewritten.
   */
  fun vertices(kind: GeometryKind, answer: JsonElement?): List<LatLon> {
    val edit = VertexEdit.of(answer as? JsonObject) ?: return emptyList()
    return if (edit.kind == kind) edit.vertices else emptyList()
  }

  /** Whether [answer] holds a shape that [vertices] cannot give back (so the screen must not offer to change it). */
  fun isOpaque(kind: GeometryKind, answer: JsonElement?): Boolean {
    if (answer == null || answer is kotlinx.serialization.json.JsonNull) return false
    return vertices(kind, answer).isEmpty()
  }

  /** The answer for [vertices], or null under the minimum (no answer yet). Coordinates are rounded to seven decimals. */
  fun toAnswer(kind: GeometryKind, vertices: List<LatLon>): JsonObject? {
    if (vertices.size < minVertices(kind)) return null
    val capped = vertices.take(MAX_VERTICES).map { LatLon(round7(it.lat), round7(it.lon)) }
    return Geometries.toGeoJson(kind, capped)
  }

  /** "12 points, 124 m" or "5 points, 1.25 ha" for the line or area as it stands; just the count below the minimum. */
  fun measure(kind: GeometryKind, vertices: List<LatLon>, locale: Locale = Locale.getDefault()): String? =
    if (vertices.size < minVertices(kind)) null else Measure.describe(kind, vertices, locale)

  /** Whether an area's outline crosses itself: two of its sides cross (the closing side included). A path may cross itself. */
  fun crossesItself(kind: GeometryKind, vertices: List<LatLon>): Boolean {
    if (kind != GeometryKind.Polygon || vertices.size < 4) return false
    val n = vertices.size
    for (i in 0 until n) {
      val a = vertices[i]
      val b = vertices[(i + 1) % n]
      for (j in i + 1 until n) {
        // Sides that share a corner only touch there.
        if (j == i + 1 || (i == 0 && j == n - 1)) continue
        if (sidesCross(a, b, vertices[j], vertices[(j + 1) % n])) return true
      }
    }
    return false
  }

  /**
   * The outline without its last points, as few as it takes to stop crossing itself, or null when that would leave
   * fewer than three points or does not help (then the person moves a corner).
   */
  fun withoutCrossing(kind: GeometryKind, vertices: List<LatLon>): List<LatLon>? {
    if (!crossesItself(kind, vertices)) return null
    var kept = vertices
    while (kept.size > 3) {
      kept = kept.dropLast(1)
      if (!crossesItself(kind, kept)) return kept
    }
    return null
  }

  private fun sidesCross(a: LatLon, b: LatLon, c: LatLon, d: LatLon): Boolean {
    fun side(p: LatLon, q: LatLon, r: LatLon): Double = (q.lon - p.lon) * (r.lat - p.lat) - (q.lat - p.lat) * (r.lon - p.lon)
    val d1 = side(a, b, c)
    val d2 = side(a, b, d)
    val d3 = side(c, d, a)
    val d4 = side(c, d, b)
    return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
  }

  private fun round7(v: Double): Double = round(v * 1e7) / 1e7

  /** Whether [vertices] can take one more point. */
  fun hasRoom(vertices: List<LatLon>): Boolean = vertices.size < MAX_VERTICES
}
