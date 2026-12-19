// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import java.util.Locale
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.sqrt
import org.gratisgis.field.feature.map.LatLon

/**
 * How long a line is and how big a polygon, for the shape bar ("5 vertices, 124 m"). Field-sized
 * shapes only: lengths are great-circle, and areas are measured on a flat projection around the
 * shape's own centre, which is within a fraction of a percent for anything a person walks. A ring
 * that crosses itself gives its net signed area, and longitudes are not wrapped across the antimeridian.
 * Units follow the locale like the portal's (imperial for US, Liberia and Myanmar).
 */
object Measure {
  private const val EARTH_RADIUS_M = 6_371_008.8

  /** The length of the path through [vertices], in metres. */
  fun lengthMetres(vertices: List<LatLon>): Double =
    vertices.zipWithNext().sumOf { (a, b) -> haversine(a, b) }

  /** The area inside [vertices] taken as a ring (it need not repeat the first vertex), in square metres. */
  fun areaSquareMetres(vertices: List<LatLon>): Double {
    if (vertices.size < 3) return 0.0
    val lat0 = vertices.map { it.lat }.average() * PI / 180
    val lon0 = vertices.map { it.lon }.average()
    val xy = vertices.map { v ->
      val x = (v.lon - lon0) * PI / 180 * cos(lat0) * EARTH_RADIUS_M
      val y = v.lat * PI / 180 * EARTH_RADIUS_M
      x to y
    }
    var twice = 0.0
    for (i in xy.indices) {
      val (x1, y1) = xy[i]
      val (x2, y2) = xy[(i + 1) % xy.size]
      twice += x1 * y2 - x2 * y1
    }
    return abs(twice) / 2
  }

  /** Which units to speak in: imperial where the portal does (#859), else metric. */
  enum class System { Metric, Imperial }

  private val IMPERIAL_COUNTRIES = setOf("US", "LR", "MM")

  /** The system a person in [locale] reads, the same set the portal uses. */
  fun systemFor(locale: Locale): System = if (locale.country in IMPERIAL_COUNTRIES) System.Imperial else System.Metric

  /** "850 m" or "1.24 km"; "420 ft" or "0.77 mi" for an imperial locale. */
  fun formatLength(metres: Double, locale: Locale = Locale.getDefault(), system: System = systemFor(locale)): String = when (system) {
    System.Metric ->
      if (metres < 1000) String.format(locale, "%.0f m", metres) else String.format(locale, "%.2f km", metres / 1000)
    System.Imperial -> {
      val feet = metres * 3.28084
      if (feet < 528) String.format(locale, "%.0f ft", feet) else String.format(locale, "%.2f mi", metres / 1609.344)
    }
  }

  /** "420 m²", "1.25 ha" or "2.40 km²"; "4,500 ft²", "3.09 ac" or "1.20 mi²" for an imperial locale. */
  fun formatArea(squareMetres: Double, locale: Locale = Locale.getDefault()): String = when (systemFor(locale)) {
    System.Metric -> when {
      squareMetres < 10_000 -> String.format(locale, "%.0f m²", squareMetres)
      squareMetres < 1_000_000 -> String.format(locale, "%.2f ha", squareMetres / 10_000)
      else -> String.format(locale, "%.2f km²", squareMetres / 1_000_000)
    }
    System.Imperial -> {
      val acres = squareMetres / 4046.8564224
      when {
        acres < 0.1 -> String.format(locale, "%,.0f ft²", squareMetres * 10.7639104)
        acres < 640 -> String.format(locale, "%.2f ac", acres)
        else -> String.format(locale, "%.2f mi²", squareMetres / 2_589_988.110336)
      }
    }
  }

  /** The size of a line or polygon in words for the bar, or null for a point or too few vertices to measure. */
  fun describe(kind: org.gratisgis.field.feature.map.GeometryKind, vertices: List<LatLon>, locale: Locale = Locale.getDefault()): String? = when (kind) {
    org.gratisgis.field.feature.map.GeometryKind.Point -> null
    org.gratisgis.field.feature.map.GeometryKind.Line -> if (vertices.size >= 2) formatLength(lengthMetres(vertices), locale) else null
    org.gratisgis.field.feature.map.GeometryKind.Polygon -> if (vertices.size >= 3) formatArea(areaSquareMetres(vertices), locale) else null
  }

  private fun haversine(a: LatLon, b: LatLon): Double {
    val dLat = (b.lat - a.lat) * PI / 180
    val dLon = (b.lon - a.lon) * PI / 180
    val h = sin(dLat / 2) * sin(dLat / 2) +
      cos(a.lat * PI / 180) * cos(b.lat * PI / 180) * sin(dLon / 2) * sin(dLon / 2)
    return 2 * EARTH_RADIUS_M * asin(sqrt(h))
  }
}
