// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

/** The three drawing kinds the map knows. Table sublayers have none and are not drawn. */
enum class GeometryKind {
  Point, Line, Polygon;

  /** Where the kind sits in the draw order, top first: points over lines over polygons. */
  val stackRank: Int get() = ordinal

  companion object {
    /** From a layer's GeoJSON geometry type or the web's `point|line|polygon`; null for a table. */
    fun from(raw: String?): GeometryKind? = when (raw?.lowercase()) {
      "point", "multipoint" -> Point
      "line", "linestring", "multilinestring", "polyline" -> Line
      "polygon", "multipolygon" -> Polygon
      else -> null
    }
  }
}

/**
 * The plain default look of a layer (decision D7): one colour per layer
 * from a fixed palette, a size per geometry kind. Honouring the web
 * map's own renderers is M3's job.
 */
object LayerStyle {
  /** Fill colours, picked by the layer's position in the map. */
  val palette: List<String> = listOf("#3b7a57", "#2563eb", "#c2410c", "#7c3aed", "#0f766e", "#b45309")

  /** Design 1d: a 15 px marker with a 2.5 px white edge. */
  const val POINT_RADIUS = 7.5f
  const val POINT_STROKE = 2.5f
  const val LINE_WIDTH = 3f
  const val POLYGON_FILL_OPACITY = 0.25f
  const val POLYGON_OUTLINE_WIDTH = 2f
  const val STROKE_COLOR = "#ffffff"

  fun colorFor(index: Int): String = palette[Math.floorMod(index, palette.size)]
}
