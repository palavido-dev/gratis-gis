// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.pow
import kotlin.math.sin
import kotlin.math.sqrt

/** One recorded position. [source] is `device` or `external`. */
data class TrackPoint(
  val lat: Double,
  val lon: Double,
  val altitudeM: Double?,
  val accuracyM: Double?,
  val speedMps: Double?,
  val fixAtMs: Long,
  val source: String,
)

/** What makes a fix worth keeping in a track. */
data class TrackPolicy(
  /** Keep a point once the position has moved this far from the last kept one. */
  val minDistanceM: Double = 3.0,
  /** Keep a point at least this often even when standing still, so the track shows a pause. */
  val heartbeatMs: Long = 30_000L,
  /** A fix looser than this is a poor fix, not a position on the route. */
  val maxAccuracyM: Double = 50.0,
)

/**
 * Decides which fixes join a track and keeps its running totals. Pure:
 * no clock, no storage, so the rules are tested on recorded logs.
 *
 * Distance is summed only over moves of at least [TrackPolicy.minDistanceM],
 * so a receiver jittering by a metre while you stand still does not walk
 * you a kilometre.
 */
class TrackRecorder(private val policy: TrackPolicy = TrackPolicy()) {

  var pointCount: Int = 0
    private set
  var distanceM: Double = 0.0
    private set
  private var last: TrackPoint? = null

  /** Resume a track already in storage, so the totals carry on from it. */
  fun resume(pointCount: Int, distanceM: Double, last: TrackPoint?) {
    this.pointCount = pointCount
    this.distanceM = distanceM
    this.last = last
  }

  /** True when [p] was kept (the caller stores it). */
  fun offer(p: TrackPoint): Boolean {
    val acc = p.accuracyM
    if (acc != null && acc > policy.maxAccuracyM) return false
    val prev = last
    if (prev == null) {
      last = p
      pointCount = 1
      return true
    }
    // A fix older than the last kept one is a replay or a clock step.
    if (p.fixAtMs <= prev.fixAtMs) return false
    val moved = Geo.distanceM(prev.lat, prev.lon, p.lat, p.lon)
    val elapsed = p.fixAtMs - prev.fixAtMs
    return when {
      moved >= policy.minDistanceM -> {
        distanceM += moved
        accept(p)
      }
      elapsed >= policy.heartbeatMs -> accept(p)
      else -> false
    }
  }

  private fun accept(p: TrackPoint): Boolean {
    last = p
    pointCount += 1
    return true
  }
}

object Geo {
  private const val EARTH_RADIUS_M = 6_371_008.8

  /** Great-circle distance in metres (haversine). */
  fun distanceM(lat1: Double, lon1: Double, lat2: Double, lon2: Double): Double {
    val p1 = Math.toRadians(lat1)
    val p2 = Math.toRadians(lat2)
    val dp = p2 - p1
    val dl = Math.toRadians(lon2 - lon1)
    val a = sin(dp / 2).pow(2) + cos(p1) * cos(p2) * sin(dl / 2).pow(2)
    return 2 * EARTH_RADIUS_M * asin(sqrt(a.coerceIn(0.0, 1.0)))
  }
}
