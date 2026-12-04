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
 * shape's own centre, which is within a fraction of a percent for anything a person walks.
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

  /** "850 m" or "1.24 km". */
  fun formatLength(metres: Double, locale: Locale = Locale.getDefault()): String =
    if (metres < 1000) String.format(locale, "%.0f m", metres) else String.format(locale, "%.2f km", metres / 1000)

  /** "420 m²", "1.25 ha" or "2.40 km²". */
  fun formatArea(squareMetres: Double, locale: Locale = Locale.getDefault()): String = when {
    squareMetres < 10_000 -> String.format(locale, "%.0f m²", squareMetres)
    squareMetres < 1_000_000 -> String.format(locale, "%.2f ha", squareMetres / 10_000)
    else -> String.format(locale, "%.2f km²", squareMetres / 1_000_000)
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
