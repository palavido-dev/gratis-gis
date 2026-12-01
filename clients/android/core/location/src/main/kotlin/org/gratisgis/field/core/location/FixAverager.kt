// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.location

/**
 * Averages a run of fixes into one position, for a point that should
 * be better than a single fix (design 1e: default 10 fixes, reject any
 * worse than 5 m, accept early by tapping).
 *
 * The mean is of latitude and longitude, which is exact enough over the
 * few metres a person stands still. The accuracy it reports is the
 * mean of the fixes' own accuracies, never the smaller figure that
 * averaging in theory earns: independent errors do not apply to a
 * receiver whose errors drift together, so claiming the better number
 * would overstate the position. With a limit set, a fix with no
 * accuracy is left out too.
 */
class FixAverager(
  /** How many fixes make a full average. */
  val target: Int = DEFAULT_TARGET,
  /** Fixes with a worse accuracy than this are left out; null keeps all. */
  val rejectOverM: Double? = DEFAULT_REJECT_OVER_M,
) {
  private var count = 0
  private var sumLat = 0.0
  private var sumLon = 0.0
  private var sumAccuracy = 0.0
  private var accuracyCount = 0
  private var sumAltitude = 0.0
  private var altitudeCount = 0
  private var lastKey: Long? = null
  private var latest: GpsFix? = null

  /** Fixes counted so far. */
  val size: Int get() = count

  /** Fixes turned away for being too inaccurate. */
  var rejected = 0
    private set

  val complete: Boolean get() = count >= target

  /**
   * Offer a fix. Returns whether it was counted. The same fix twice
   * (same monotonic time) counts once, since the platform may hand
   * back the last fix again.
   */
  fun add(fix: GpsFix): Boolean {
    if (fix.elapsedMs == lastKey) return false
    lastKey = fix.elapsedMs
    val acc = fix.accuracyM
    // With a limit set, a fix that does not say how good it is cannot pass it.
    if (rejectOverM != null && (acc == null || acc > rejectOverM)) {
      rejected++
      return false
    }
    count++
    sumLat += fix.lat
    sumLon += fix.lon
    if (acc != null) {
      sumAccuracy += acc
      accuracyCount++
    }
    fix.altitudeM?.let {
      sumAltitude += it
      altitudeCount++
    }
    latest = fix
    return true
  }

  /** The running mean accuracy in metres, null until a fix with one is counted. */
  val accuracyM: Double? get() = if (accuracyCount == 0) null else sumAccuracy / accuracyCount

  /** The averaged position as a fix (timed like the latest counted fix), or null with none counted. */
  fun result(): GpsFix? {
    val last = latest ?: return null
    return last.copy(
      lat = sumLat / count,
      lon = sumLon / count,
      accuracyM = accuracyM,
      altitudeM = if (altitudeCount == 0) null else sumAltitude / altitudeCount,
    )
  }

  companion object {
    const val DEFAULT_TARGET = 10
    const val DEFAULT_REJECT_OVER_M = 5.0
  }
}
