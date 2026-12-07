// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale

/** A position fix the camera may write into a photo. */
data class GeoFix(val latitude: Double, val longitude: Double, val accuracyMeters: Float? = null)

/** The device's current fix, when it has one. `:core:location` supplies it later. */
fun interface FixProvider {
  fun current(): GeoFix?
}

/**
 * Size and text rules for a captured photo. Pure, so the JVM tests
 * cover them.
 *
 * The web app does not resize a photo: the browser hands over the
 * camera's own file (the server accepts up to 25 MB). A phone camera's
 * 12 to 50 MP JPEG is the size of a field day's data allowance, so the
 * app keeps the longest edge to [MAX_EDGE] and writes JPEG at
 * [JPEG_QUALITY], which is plenty to read a pole tag or a pipe label.
 */
object PhotoSizing {
  const val MAX_EDGE = 2048
  const val JPEG_QUALITY = 85

  /** The size a [width] x [height] picture is scaled to. Never larger than it is. */
  fun fit(width: Int, height: Int, maxEdge: Int = MAX_EDGE): Pair<Int, Int> {
    require(width > 0 && height > 0 && maxEdge > 0) { "sizes must be positive" }
    val longest = maxOf(width, height)
    if (longest <= maxEdge) return width to height
    val scale = maxEdge.toDouble() / longest
    return maxOf(1, Math.round(width * scale).toInt()) to maxOf(1, Math.round(height * scale).toInt())
  }

  /** The `inSampleSize` that gets a bitmap of [width] x [height] to at least [target] on its longest edge. */
  fun sampleSize(width: Int, height: Int, target: Int): Int {
    var sample = 1
    var longest = maxOf(width, height)
    while (longest / 2 >= target) {
      longest /= 2
      sample *= 2
    }
    return sample
  }
}

/** The text burned into a stamped photo (time, accuracy, coordinates). */
object PhotoStamp {
  private val time: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss 'UTC'").withZone(ZoneOffset.UTC)

  fun lines(capturedAt: Instant, fix: GeoFix?): List<String> {
    val out = mutableListOf(time.format(capturedAt))
    if (fix != null) {
      out += String.format(Locale.ROOT, "%.6f, %.6f", fix.latitude, fix.longitude)
      fix.accuracyMeters?.let { out += String.format(Locale.ROOT, "±%.0f m", it) }
    }
    return out
  }
}
