// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.feature.map.ClassPreset
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LayerPaint
import org.gratisgis.field.feature.map.LayerRenderer
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapSketch

/** A layer a feature can be added to, as the template picker lists it. */
data class CaptureTemplate(
  val dataLayerId: String,
  val layerKey: String,
  /** The layer's name. */
  val label: String,
  val kind: GeometryKind,
  /** One class of a layer drawn by unique values: its words, colour and the answer it starts the form with. Null for a whole layer. */
  val className: String? = null,
  val color: String? = null,
  val preset: ClassPreset? = null,
) {
  /** The layer's id: what a saved shape, a draft and the form are matched by. */
  val id: String get() = "$dataLayerId/$layerKey"

  /** Unique among the rows of the Collect list, where several rows can share a layer. */
  val rowId: String get() = if (className == null) id else "$id#${preset?.value ?: className}"

  /** The words on the row: the class, or the layer's name for a layer with one symbol. */
  val rowLabel: String get() = className ?: label

  /** True when the row matches what is typed in the Collect list's filter: a class word or the layer's name. */
  fun matches(filter: String): Boolean {
    val f = filter.trim()
    return f.isEmpty() || label.contains(f, ignoreCase = true) || className?.contains(f, ignoreCase = true) == true
  }

  companion object {
    /** The row a saved shape was started from; a class that is gone leaves the layer's plain row (no start value). */
    fun resolve(templates: List<CaptureTemplate>, layerId: String, classValue: String?): CaptureTemplate? {
      val ofLayer = templates.filter { it.id == layerId }
      return ofLayer.firstOrNull { classValue != null && it.preset?.value == classValue }
        ?: ofLayer.firstOrNull()?.let { if (classValue == null && it.className == null) it else it.copy(className = null, color = null, preset = null) }
    }

    /**
     * The rows one layer adds to the Collect list. A layer drawn by unique values has a row per class, in the author's
     * order; every other layer has one row. Class breaks and time bins are ranges, not one value to start a form with,
     * so they stay one row. A class whose value is empty is the layer's "no value" and starts nothing.
     */
    fun rowsFor(dataLayerId: String, layerKey: String, label: String, kind: GeometryKind, paint: LayerPaint?): List<CaptureTemplate> {
      val r = paint?.renderer as? LayerRenderer.UniqueValues
      if (r == null || r.field.isBlank() || r.categories.isEmpty()) return listOf(CaptureTemplate(dataLayerId, layerKey, label, kind, color = paint?.swatchColor(kind)))
      return r.categories.map { (value, color) ->
        CaptureTemplate(
          dataLayerId, layerKey, label, kind,
          className = value.ifEmpty { "(empty)" },
          color = color,
          preset = if (value.isEmpty()) null else ClassPreset(r.field, value),
        )
      }
    }
  }
}

/** What the capture flow hands to the form flow: where, and on which layer. */
data class PlacedFeature(
  val template: CaptureTemplate,
  /** GeoJSON geometry, validated by the engine. */
  val geometry: JsonObject,
  /** The device fix to stamp into the layer's GPS columns, when one was fresh. The engine decides whether it applies. */
  val fix: GpsFix?,
  /** The new feature's id: the form's draft id, and what a saved shape is matched with after a kill. */
  val id: String = java.util.UUID.randomUUID().toString(),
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

  /** The vertices of a GeoJSON geometry, in order (a polygon's closing vertex dropped); empty for anything else. */
  fun verticesOf(geometry: kotlinx.serialization.json.JsonElement?): List<LatLon> {
    val obj = geometry as? JsonObject ?: return emptyList()
    fun pos(e: kotlinx.serialization.json.JsonElement): LatLon? {
      val a = e as? JsonArray ?: return null
      val lon = (a.getOrNull(0) as? JsonPrimitive)?.content?.toDoubleOrNull() ?: return null
      val lat = (a.getOrNull(1) as? JsonPrimitive)?.content?.toDoubleOrNull() ?: return null
      return LatLon(lat, lon)
    }
    val coordinates = obj["coordinates"]
    return when ((obj["type"] as? JsonPrimitive)?.content) {
      "Point" -> listOfNotNull(coordinates?.let(::pos))
      "LineString" -> (coordinates as? JsonArray)?.mapNotNull(::pos).orEmpty()
      "Polygon" -> {
        val ring = ((coordinates as? JsonArray)?.firstOrNull() as? JsonArray)?.mapNotNull(::pos).orEmpty()
        if (ring.size > 1 && ring.first() == ring.last()) ring.dropLast(1) else ring
      }
      else -> emptyList()
    }
  }

  /** What the map draws for a placed GeoJSON [geometry], or null when it is not one the capture flow makes. */
  fun sketchOf(geometry: kotlinx.serialization.json.JsonElement?): String? {
    val obj = geometry as? JsonObject ?: return null
    val kind = when ((obj["type"] as? JsonPrimitive)?.content) {
      "Point" -> GeometryKind.Point
      "LineString" -> GeometryKind.Line
      "Polygon" -> GeometryKind.Polygon
      else -> return null
    }
    val vertices = verticesOf(obj)
    return if (vertices.isEmpty()) null else sketch(kind, vertices)
  }

  /** The engine's name for [kind], for `geometry.validate`'s `expected`. */
  fun engineName(kind: GeometryKind): String = when (kind) {
    GeometryKind.Point -> "Point"
    GeometryKind.Line -> "LineString"
    GeometryKind.Polygon -> "Polygon"
  }
}
