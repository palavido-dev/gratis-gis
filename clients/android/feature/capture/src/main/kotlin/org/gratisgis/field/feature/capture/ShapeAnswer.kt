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
    val capped = vertices.take(MAX_VERTICES).map { LatLon(round7(it.lat), round7(wrapLon(it.lon))) }
    return Geometries.toGeoJson(kind, capped)
  }

  /** "12 points, 124 m" or "5 points, 1.25 ha" for the line or area as it stands; just the count below the minimum. */
  fun measure(kind: GeometryKind, vertices: List<LatLon>, locale: Locale = Locale.getDefault()): String? =
    if (vertices.size < minVertices(kind)) null else Measure.describe(kind, vertices, locale)

  /**
   * Whether an area's outline crosses itself, the same test the portal applies (form-schema `polygonProblem`): two sides
   * touch or cross, or a side doubles back over its neighbour. The closing side counts. A path may cross itself.
   */
  fun crossesItself(kind: GeometryKind, vertices: List<LatLon>): Boolean {
    if (kind != GeometryKind.Polygon || vertices.size < 3) return false
    val v = vertices.map { LatLon(round7(it.lat), round7(it.lon)) }
    val ring = v + v.first()
    val segs = ring.size - 1
    for (i in 0 until segs) {
      for (j in i + 1 until segs) {
        val adjacent = j == i + 1 || (i == 0 && j == segs - 1)
        if (adjacent) {
          val shared = if (j == i + 1) ring[j] else ring[0]
          val a = if (j == i + 1) ring[i] else ring[1]
          val b = if (j == i + 1) ring[j + 1] else ring[segs - 1]
          if (adjacentOverlap(a, shared, b)) return true
          continue
        }
        if (sidesTouch(ring[i], ring[i + 1], ring[j], ring[j + 1])) return true
      }
    }
    return false
  }

  /** Whether the corners of an area enclose nothing (all on one line), which the portal refuses. */
  fun enclosesNothing(kind: GeometryKind, vertices: List<LatLon>): Boolean {
    if (kind != GeometryKind.Polygon || vertices.size < 3) return false
    val v = vertices.map { LatLon(round7(it.lat), round7(it.lon)) }
    val ring = v + v.first()
    var sum = 0.0
    for (i in 0 until ring.size - 1) sum += ring[i].lon * ring[i + 1].lat - ring[i + 1].lon * ring[i].lat
    return sum == 0.0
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

  private fun cross(o: LatLon, a: LatLon, b: LatLon): Double = (a.lon - o.lon) * (b.lat - o.lat) - (a.lat - o.lat) * (b.lon - o.lon)

  private fun onSegment(a: LatLon, b: LatLon, p: LatLon): Boolean =
    minOf(a.lon, b.lon) <= p.lon && p.lon <= maxOf(a.lon, b.lon) && minOf(a.lat, b.lat) <= p.lat && p.lat <= maxOf(a.lat, b.lat)

  /** Whether the closed sides a-b and c-d share any point. */
  private fun sidesTouch(a: LatLon, b: LatLon, c: LatLon, d: LatLon): Boolean {
    val d1 = cross(a, b, c)
    val d2 = cross(a, b, d)
    val d3 = cross(c, d, a)
    val d4 = cross(c, d, b)
    if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true
    if (d1 == 0.0 && onSegment(a, b, c)) return true
    if (d2 == 0.0 && onSegment(a, b, d)) return true
    if (d3 == 0.0 && onSegment(c, d, a)) return true
    if (d4 == 0.0 && onSegment(c, d, b)) return true
    return false
  }

  /** Neighbouring sides meet at one corner; they only collide if one doubles back over the other. */
  private fun adjacentOverlap(a: LatLon, shared: LatLon, b: LatLon): Boolean {
    if (cross(a, shared, b) != 0.0) return false
    return (a.lon - shared.lon) * (b.lon - shared.lon) + (a.lat - shared.lat) * (b.lat - shared.lat) > 0
  }

  private fun round7(v: Double): Double = round(v * 1e7) / 1e7

  /** A longitude brought into -180..180 (a map panned round the world reports one outside it), as the web does. */
  fun wrapLon(lon: Double): Double = if (!lon.isFinite() || lon in -180.0..180.0) lon else ((lon + 180.0) % 360.0 + 360.0) % 360.0 - 180.0

  /** Whether [vertices] can take one more point. */
  fun hasRoom(vertices: List<LatLon>): Boolean = vertices.size < MAX_VERTICES
}
