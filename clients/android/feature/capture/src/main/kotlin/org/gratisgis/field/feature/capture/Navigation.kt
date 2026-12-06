// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlin.math.abs
import kotlin.math.asin
import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sin
import kotlin.math.sqrt
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.core.location.GpsBanners
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.feature.map.LatLon

/**
 * The maths behind "navigate to feature": how far, which way, and which heading to trust. Straight
 * line only, no routing. The web field app uses the same rules.
 */
object Navigation {
  private const val EARTH_RADIUS_M = 6_371_008.8

  /** Walking at least this fast, the GPS course is trusted over the compass. */
  const val COURSE_MIN_SPEED_MPS = 0.8

  /**
   * The fix to steer by: [fix] unless it is older than [org.gratisgis.field.core.location.GpsBanners.STALE_AFTER_MS]
   * (signal lost, or a receiver that stopped), when a frozen position would give a confident wrong arrow.
   */
  fun liveFix(fix: GpsFix?, nowElapsedMs: Long): GpsFix? =
    fix?.takeIf { !GpsBanners.isStale(it, nowElapsedMs) }

  fun distanceMetres(a: LatLon, b: LatLon): Double {
    val dLat = Math.toRadians(b.lat - a.lat)
    val dLon = Math.toRadians(b.lon - a.lon)
    val h = sin(dLat / 2) * sin(dLat / 2) +
      cos(Math.toRadians(a.lat)) * cos(Math.toRadians(b.lat)) * sin(dLon / 2) * sin(dLon / 2)
    return 2 * EARTH_RADIUS_M * asin(min(1.0, sqrt(h)))
  }

  /** Initial bearing from [a] to [b], degrees clockwise from true north, 0 until 360. */
  fun bearingDegrees(a: LatLon, b: LatLon): Double {
    val p1 = Math.toRadians(a.lat)
    val p2 = Math.toRadians(b.lat)
    val dl = Math.toRadians(b.lon - a.lon)
    val y = sin(dl) * cos(p2)
    val x = cos(p1) * sin(p2) - sin(p1) * cos(p2) * cos(dl)
    return normalize(Math.toDegrees(atan2(y, x)))
  }

  fun normalize(deg: Double): Double = ((deg % 360) + 360) % 360

  /** The shortest turn from [from] to [to], in -180 (exclusive) to 180. */
  fun signedTurn(from: Double, to: Double): Double {
    val d = normalize(to - from)
    return if (d > 180) d - 360 else d
  }

  /** Within this many metres of the feature counts as arrived: the fix accuracy, held between 3 and 10 m. */
  fun arrivalRadiusMetres(accuracyM: Double?): Double = (accuracyM ?: 0.0).coerceIn(3.0, 10.0)

  /**
   * The spot to walk to. A point is itself. For a line or a polygon it is the nearest point on it
   * to [from], so the distance counts down as the nearest part is reached, not the middle. Inside
   * a polygon the answer is [from] itself (arrived). Null for a shape with no coordinates.
   */
  fun target(geometry: JsonObject?, from: LatLon): LatLon? {
    geometry ?: return null
    val coords = geometry["coordinates"] as? JsonArray ?: return null
    return when ((geometry["type"] as? JsonPrimitive)?.contentOrNull) {
      "Point" -> position(coords)
      "MultiPoint" -> nearest(from, coords.mapNotNull { (it as? JsonArray)?.let(::position) })
      "LineString" -> onPath(from, path(coords))
      "MultiLineString" -> nearest(from, coords.mapNotNull { (it as? JsonArray)?.let { l -> onPath(from, path(l)) } })
      "Polygon" -> polygon(from, coords)
      "MultiPolygon" -> nearest(from, coords.mapNotNull { (it as? JsonArray)?.let { p -> polygon(from, p) } })
      else -> null
    }
  }

  private fun polygon(from: LatLon, rings: JsonArray): LatLon? {
    val all = rings.mapNotNull { (it as? JsonArray)?.let(::path) }
    val outer = all.firstOrNull() ?: return null
    if (outer.isEmpty()) return null
    val inHole = all.drop(1).any { contains(it, from) }
    if (contains(outer, from) && !inHole) return from
    return nearest(from, all.mapNotNull { onPath(from, it) })
  }

  private fun path(arr: JsonArray): List<LatLon> = arr.mapNotNull { (it as? JsonArray)?.let(::position) }

  private fun position(arr: JsonArray): LatLon? {
    val lon = (arr.getOrNull(0) as? JsonPrimitive)?.doubleOrNull ?: return null
    val lat = (arr.getOrNull(1) as? JsonPrimitive)?.doubleOrNull ?: return null
    return LatLon(lat, lon)
  }

  private fun nearest(from: LatLon, pts: List<LatLon>): LatLon? = pts.minByOrNull { distanceMetres(from, it) }

  private fun onPath(from: LatLon, path: List<LatLon>): LatLon? {
    if (path.isEmpty()) return null
    if (path.size == 1) return path[0]
    return path.zipWithNext().map { (a, b) -> onSegment(from, a, b) }.minByOrNull { distanceMetres(from, it) }
  }

  /** The nearest point to [p] on the segment a to b, on a flat projection around [p]. */
  private fun onSegment(p: LatLon, a: LatLon, b: LatLon): LatLon {
    val k = cos(Math.toRadians(p.lat))
    val ax = (a.lon - p.lon) * k
    val ay = a.lat - p.lat
    val dx = (b.lon - p.lon) * k - ax
    val dy = (b.lat - p.lat) - ay
    val len2 = dx * dx + dy * dy
    val t = if (len2 == 0.0) 0.0 else max(0.0, min(1.0, -(ax * dx + ay * dy) / len2))
    return LatLon(a.lat + (b.lat - a.lat) * t, a.lon + (b.lon - a.lon) * t)
  }

  private fun contains(ring: List<LatLon>, p: LatLon): Boolean {
    var inside = false
    var j = ring.size - 1
    for (i in ring.indices) {
      val (yi, xi) = ring[i].lat to ring[i].lon
      val (yj, xj) = ring[j].lat to ring[j].lon
      if ((yi > p.lat) != (yj > p.lat) && p.lon < (xj - xi) * (p.lat - yi) / (yj - yi) + xi) inside = !inside
      j = i
    }
    return inside
  }

  enum class HeadingSource { Course, Compass, None }

  data class Heading(val degrees: Double?, val source: HeadingSource)

  /** Compass while standing, GPS course while moving: a phone compass is thrown off by vehicles and rebar. */
  fun chooseHeading(speedMps: Double?, courseDeg: Double?, compassDeg: Double?): Heading = when {
    speedMps != null && speedMps >= COURSE_MIN_SPEED_MPS && courseDeg != null && courseDeg.isFinite() ->
      Heading(normalize(courseDeg), HeadingSource.Course)
    compassDeg != null && compassDeg.isFinite() -> Heading(normalize(compassDeg), HeadingSource.Compass)
    else -> Heading(null, HeadingSource.None)
  }

  /**
   * True when the compass swung around while the person stood still: the mean step between
   * successive readings in [samples] is over [thresholdDeg]. Needs a full window to say so.
   */
  fun compassUnsteady(samples: List<Double>, window: Int = 20, thresholdDeg: Double = 25.0): Boolean {
    if (samples.size < window) return false
    val recent = samples.takeLast(window)
    val mean = recent.zipWithNext().sumOf { (a, b) -> abs(signedTurn(a, b)) } / (window - 1)
    return mean > thresholdDeg
  }

}
