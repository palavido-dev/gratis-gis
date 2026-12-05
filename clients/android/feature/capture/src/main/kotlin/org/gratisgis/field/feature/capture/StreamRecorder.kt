// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.sqrt
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.feature.map.LatLon

/** When streaming capture drops a vertex. Distance and time both apply when both are set: whichever comes first. */
data class StreamPolicy(
  /** Drop a vertex once the position is this far from the last vertex. Null turns the distance rule off. */
  val distanceM: Double? = DEFAULT_DISTANCE_M,
  /** Drop a vertex at least this often. Null (the default) turns the time rule off. */
  val intervalMs: Long? = null,
  /** A fix looser than this is skipped and counted. Null means no limit. */
  val maxAccuracyM: Double? = FALLBACK_MAX_ACCURACY_M,
) {
  companion object {
    const val DEFAULT_DISTANCE_M = 3.0
    /** With no collection requirement, a fix this loose is not a position on a walked line. */
    const val FALLBACK_MAX_ACCURACY_M = 25.0
  }
}

/** What streaming does with one fix. */
enum class StreamVerdict { Keep, SkipAccuracy, Skip }

/**
 * Decides which fixes become vertices while streaming. Pure: no clock and no storage.
 * Distance is measured from the last vertex whoever placed it, so a vertex put by hand
 * while paused restarts the spacing from there.
 */
class StreamRecorder(private val policy: StreamPolicy) {
  private var lastElapsedMs: Long? = null

  /** Forget the time of the last vertex (a fresh stream, or a resume). */
  fun reset() {
    lastElapsedMs = null
  }

  fun offer(fix: GpsFix, last: LatLon?): StreamVerdict {
    val acc = fix.accuracyM
    val limit = policy.maxAccuracyM
    if (limit != null && (acc == null || acc > limit)) return StreamVerdict.SkipAccuracy
    val prevAt = lastElapsedMs
    if (last == null) {
      lastElapsedMs = fix.elapsedMs
      return StreamVerdict.Keep
    }
    if (prevAt != null && fix.elapsedMs <= prevAt) return StreamVerdict.Skip
    val moved = Measure.lengthMetres(listOf(last, LatLon(fix.lat, fix.lon)))
    val byDistance = policy.distanceM?.let { moved >= it } ?: false
    val byTime = policy.intervalMs?.let { ms -> prevAt != null && fix.elapsedMs - prevAt >= ms && moved > 0.0 } ?: false
    // A policy with neither rule still must not flood: fall back to the default spacing.
    val fallback = policy.distanceM == null && policy.intervalMs == null && moved >= StreamPolicy.DEFAULT_DISTANCE_M
    return if (byDistance || byTime || fallback) {
      lastElapsedMs = fix.elapsedMs
      StreamVerdict.Keep
    } else {
      StreamVerdict.Skip
    }
  }
}

/** Thinning for a streamed path: drops vertices that sit within a tolerance of the line between their neighbours. */
object Thin {
  /**
   * Douglas-Peucker over [vertices]. The ends and every index in [keep] (vertices placed by hand) always survive.
   * [toleranceM] is a flat-earth distance, fine at field scale.
   */
  fun simplify(vertices: List<LatLon>, toleranceM: Double, keep: Set<Int> = emptySet()): List<Int> {
    val n = vertices.size
    if (n <= 2) return vertices.indices.toList()
    val lat0 = vertices.map { it.lat }.average() * PI / 180
    val mPerDegLat = 111_320.0
    val mPerDegLon = 111_320.0 * cos(lat0)
    val xs = DoubleArray(n) { vertices[it].lon * mPerDegLon }
    val ys = DoubleArray(n) { vertices[it].lat * mPerDegLat }
    val marked = BooleanArray(n)
    marked[0] = true
    marked[n - 1] = true
    keep.forEach { if (it in 0 until n) marked[it] = true }

    fun dist(i: Int, a: Int, b: Int): Double {
      val dx = xs[b] - xs[a]
      val dy = ys[b] - ys[a]
      val len2 = dx * dx + dy * dy
      if (len2 == 0.0) return sqrt((xs[i] - xs[a]).let { it * it } + (ys[i] - ys[a]).let { it * it })
      return abs(dy * (xs[i] - xs[a]) - dx * (ys[i] - ys[a])) / sqrt(len2)
    }

    // Segments between marked vertices, simplified independently, iteratively.
    val stack = ArrayDeque<Pair<Int, Int>>()
    var start = 0
    for (i in 1 until n) if (marked[i]) {
      stack.addLast(start to i)
      start = i
    }
    while (stack.isNotEmpty()) {
      val (a, b) = stack.removeLast()
      if (b - a < 2) continue
      var far = -1
      var farD = toleranceM
      for (i in a + 1 until b) {
        val d = dist(i, a, b)
        if (d > farD) {
          farD = d
          far = i
        }
      }
      if (far >= 0) {
        marked[far] = true
        stack.addLast(a to far)
        stack.addLast(far to b)
      }
    }
    return marked.indices.filter { marked[it] }
  }
}
