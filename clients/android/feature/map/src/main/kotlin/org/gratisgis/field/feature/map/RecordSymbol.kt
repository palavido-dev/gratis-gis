// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * How one record looks on the map, for a row in a list: its shape, its colours and, when the layer is drawn by
 * unique values, the class it falls in. Computed from the layer's cached look and the record's own answers, so it
 * needs no network. Mirrors iOS.
 */
data class RecordSymbol(
  val kind: GeometryKind,
  /** A CSS colour: the dot, the line, or the polygon's fill. */
  val color: String,
  /** A CSS colour for a point's edge or a polygon's outline. */
  val strokeColor: String,
  /** 0 to 1: the polygon fill's opacity, with the layer's opacity in. */
  val fillOpacity: Double,
  /** The class value when the layer is classified by unique values and the record has one. */
  val classValue: String?,
)

object RecordSymbols {
  /** The layer's look with no record to classify (a deleted record, or one not on the phone): the plain symbol. */
  fun plain(spec: MapLayerSpec): RecordSymbol = of(spec, null)

  /**
   * The symbol for a record with [properties] (its answers) on [spec]'s layer. [labels] is the form's own words for
   * the class field's values (`value` to `label`); a value it does not name shows as the tidied value.
   */
  fun of(spec: MapLayerSpec, properties: JsonObject?, labels: Map<String, String> = emptyMap()): RecordSymbol {
    val paint = spec.paint
    val base = paint.swatchColor(spec.kind)
    var color = base
    var classValue: String? = null
    var driven = false
    if (properties != null) {
      when (val r = paint.renderer) {
        LayerRenderer.Simple -> Unit
        is LayerRenderer.UniqueValues -> {
          val value = text(properties[r.field])
          // The first category with the value wins, as in the map's own match expression.
          val hit = value?.let { v -> r.categories.firstOrNull { it.first == v } }
          if (hit != null) {
            color = hit.second
            classValue = labels[hit.first]?.takeIf { it.isNotBlank() } ?: tidy(hit.first)
            driven = true
          }
        }
        is LayerRenderer.ClassBreaks -> {
          val n = text(properties[r.field])?.toDoubleOrNull()
          val classes = WebMapStyles.normalizeClassBreaks(r.stops, r.colors)
          if (n != null && classes != null) {
            // MapLibre `step`: below the first stop is the first colour, a stop's own value starts its colour.
            val i = classes.first.indexOfLast { n >= it } + 1
            color = classes.second[i]
            driven = true
          }
        }
        is LayerRenderer.TimeBins -> {
          val v = (properties[r.field] as? JsonPrimitive)?.takeIf { it !is JsonNull && it.isString }?.content
          val ok = r.boundaries.isNotEmpty() && r.binColors.size == r.boundaries.size + 1
          color = when {
            v == null || !ok -> r.defaultColor
            else -> {
              val i = r.boundaries.indexOfFirst { v < it }
              r.binColors[if (i < 0) r.boundaries.size else i]
            }
          }
          driven = true
        }
      }
    }
    val stroke = when (spec.kind) {
      GeometryKind.Point -> paint.point.strokeColor
      GeometryKind.Line -> color
      // A data-driven polygon is outlined in its class colour, as the map does.
      GeometryKind.Polygon -> if (driven) color else paint.polygon.strokeColor
    }
    return RecordSymbol(
      kind = spec.kind,
      color = color,
      strokeColor = stroke,
      fillOpacity = (if (spec.kind == GeometryKind.Polygon) paint.polygon.fillOpacity else 1.0) * paint.opacity,
      classValue = classValue,
    )
  }

  private fun text(v: kotlinx.serialization.json.JsonElement?): String? =
    (v as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull?.takeIf { it.isNotEmpty() }

  /** A stored code that reads as one word ("downed_tree") as words; anything else as it is. */
  internal fun tidy(value: String): String {
    val s = value.trim()
    if (!s.contains('_') || s.contains(' ')) return s
    val words = s.replace('_', ' ').trim()
    return words.replaceFirstChar { it.uppercase() }
  }
}
