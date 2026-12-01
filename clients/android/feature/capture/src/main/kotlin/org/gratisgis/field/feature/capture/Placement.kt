// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapSketch

/** A layer a feature can be added to, as the template picker lists it. */
data class CaptureTemplate(
  val dataLayerId: String,
  val layerKey: String,
  val label: String,
  val kind: GeometryKind,
) {
  val id: String get() = "$dataLayerId/$layerKey"
}

/** What the capture flow hands to the form flow: where, and on which layer. */
data class PlacedFeature(
  val template: CaptureTemplate,
  /** GeoJSON geometry, validated by the engine. */
  val geometry: JsonObject,
  /** The device fix to stamp into the layer's GPS columns, when one was fresh. The engine decides whether it applies. */
  val fix: GpsFix?,
)

/** A problem the engine's `geometry.validate` found. */
data class GeometryProblem(val code: String, val need: Int? = null, val have: Int? = null)

/** The vertices placed so far, in order. No rule about their validity lives here; the engine owns that. */
object Geometries {

  /** The GeoJSON for [vertices] as [kind]; a polygon's ring is closed for you. Null with no vertices. */
  fun toGeoJson(kind: GeometryKind, vertices: List<LatLon>): JsonObject? {
    if (vertices.isEmpty()) return null
    fun pos(p: LatLon) = buildJsonArray { add(JsonPrimitive(p.lon)); add(JsonPrimitive(p.lat)) }
    return when (kind) {
      GeometryKind.Point -> buildJsonObject {
        put("type", "Point")
        put("coordinates", pos(vertices.last()))
      }
      GeometryKind.Line -> buildJsonObject {
        put("type", "LineString")
        put("coordinates", JsonArray(vertices.map(::pos)))
      }
      GeometryKind.Polygon -> {
        val ring = if (vertices.size > 1 && vertices.first() == vertices.last()) vertices else vertices + vertices.first()
        buildJsonObject {
          put("type", "Polygon")
          put("coordinates", JsonArray(listOf(JsonArray(ring.map(::pos)))))
        }
      }
    }
  }

  /** What the map draws while [vertices] are being placed. */
  fun sketch(kind: GeometryKind, vertices: List<LatLon>): String = when (kind) {
    GeometryKind.Point -> MapSketch.points(vertices)
    GeometryKind.Line -> MapSketch.line(vertices)
    GeometryKind.Polygon -> MapSketch.polygon(vertices)
  }

  /** The engine's name for [kind], for `geometry.validate`'s `expected`. */
  fun engineName(kind: GeometryKind): String = when (kind) {
    GeometryKind.Point -> "Point"
    GeometryKind.Line -> "LineString"
    GeometryKind.Polygon -> "Polygon"
  }
}
