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

  private fun round7(v: Double): Double = round(v * 1e7) / 1e7

  /** Whether [vertices] can take one more point. */
  fun hasRoom(vertices: List<LatLon>): Boolean = vertices.size < MAX_VERTICES
}
