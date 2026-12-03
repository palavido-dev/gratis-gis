// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LatLon
import kotlin.math.cos

/**
 * The vertices of an existing feature while one of them is moved: the
 * list, which one is picked, and the geometry that results. No rule
 * about whether the result may be saved lives here; the engine owns
 * that ([PlacementEngine.validate]).
 *
 * A polygon's ring is held without its closing vertex and closed again
 * on the way out ([Geometries.toGeoJson]).
 */
data class VertexEdit(
  val kind: GeometryKind,
  val vertices: List<LatLon>,
  /** What the shape was when editing began, for "start over". */
  val original: List<LatLon>,
  val selected: Int? = null,
) {
  /** The vertex nearest [center], by ground distance, or null for a shape with none. */
  fun nearestTo(center: LatLon): Int? =
    vertices.indices.minByOrNull { groundMetresSquared(vertices[it], center) }

  fun select(index: Int?): VertexEdit = copy(selected = index?.takeIf { it in vertices.indices })

  /** Move the picked vertex to [to]; nothing happens with none picked. */
  fun moveSelectedTo(to: LatLon): VertexEdit {
    val i = selected ?: return this
    return copy(vertices = vertices.toMutableList().also { it[i] = to })
  }

  fun reset(): VertexEdit = copy(vertices = original, selected = if (kind == GeometryKind.Point) 0 else null)

  val changed: Boolean get() = vertices != original

  /** The GeoJSON geometry for the vertices as they are now. */
  fun toGeoJson(): JsonObject? = Geometries.toGeoJson(kind, vertices)

  /** What the map draws: the outline, a dot per vertex and a ring on the picked one. */
  fun sketch(): String = org.gratisgis.field.feature.map.MapSketch.editing(kind, vertices, selected)

  companion object {
    /**
     * Reads a Point, LineString or single-ring Polygon. Null for anything
     * else (a multi-part shape, a polygon with holes): moving a vertex of
     * those would lose a part, so they are not edited here.
     */
    fun of(geometry: JsonObject?): VertexEdit? {
      geometry ?: return null
      val coords = geometry["coordinates"] as? JsonArray ?: return null
      return when ((geometry["type"] as? JsonPrimitive)?.contentOrNull) {
        "Point" -> position(coords)?.let { VertexEdit(GeometryKind.Point, listOf(it), listOf(it), selected = 0) }
        "LineString" -> positions(coords)?.takeIf { it.size >= 2 }?.let { VertexEdit(GeometryKind.Line, it, it) }
        "Polygon" -> {
          if (coords.size != 1) return null
          val ring = positions(coords[0] as? JsonArray ?: return null) ?: return null
          val open = if (ring.size > 1 && ring.first() == ring.last()) ring.dropLast(1) else ring
          if (open.size < 3) null else VertexEdit(GeometryKind.Polygon, open, open)
        }
        else -> null
      }
    }

    private fun positions(arr: JsonArray): List<LatLon>? {
      val out = ArrayList<LatLon>(arr.size)
      for (el in arr) out += position(el as? JsonArray ?: return null) ?: return null
      return out
    }

    private fun position(arr: JsonArray): LatLon? {
      val lon = (arr.getOrNull(0) as? JsonPrimitive)?.doubleOrNull ?: return null
      val lat = (arr.getOrNull(1) as? JsonPrimitive)?.doubleOrNull ?: return null
      return LatLon(lat, lon)
    }

    /** Squared ground distance in metres, near enough for "which vertex is closest". */
    internal fun groundMetresSquared(a: LatLon, b: LatLon): Double {
      val dy = (a.lat - b.lat) * METRES_PER_DEGREE
      val dx = (a.lon - b.lon) * METRES_PER_DEGREE * cos(Math.toRadians((a.lat + b.lat) / 2))
      return dx * dx + dy * dy
    }

    private const val METRES_PER_DEGREE = 111_320.0
  }
}
