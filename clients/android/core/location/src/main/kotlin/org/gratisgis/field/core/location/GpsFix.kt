// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.location

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * One position fix from the device's own receiver.
 *
 * Mirrors the web client's `GpsPosition` so the engine's GPS stamp
 * reads either one. [elapsedMs] is on the monotonic clock
 * (`SystemClock.elapsedRealtime`), which is what age is measured on:
 * the wall clock can be wrong or change under a fix.
 */
data class GpsFix(
  val lat: Double,
  val lon: Double,
  /** Horizontal accuracy in metres, null when the receiver gave none. */
  val accuracyM: Double?,
  val altitudeM: Double? = null,
  val altitudeAccuracyM: Double? = null,
  val headingDeg: Double? = null,
  val speedMps: Double? = null,
  /** Wall clock time of the fix, epoch milliseconds. */
  val fixAtMs: Long,
  /** Monotonic time of the fix, milliseconds. */
  val elapsedMs: Long,
  /** Satellites used in this fix, when the receiver reports it. */
  val satellitesUsed: Int? = null,
) {
  /** How old the fix is at [nowElapsedMs] on the monotonic clock. */
  fun ageMs(nowElapsedMs: Long): Long = (nowElapsedMs - elapsedMs).coerceAtLeast(0)

  /** The `fix` argument of the engine's `feature.stampGps`. */
  fun toEngineJson(): JsonObject = buildJsonObject {
    put("lon", lon)
    put("lat", lat)
    put("accuracyM", accuracyM?.let { JsonPrimitive(it) } ?: JsonNull)
    put("altitudeM", altitudeM?.let { JsonPrimitive(it) } ?: JsonNull)
    put("altitudeAccuracyM", altitudeAccuracyM?.let { JsonPrimitive(it) } ?: JsonNull)
    put("headingDeg", headingDeg?.let { JsonPrimitive(it) } ?: JsonNull)
    put("speedMps", speedMps?.let { JsonPrimitive(it) } ?: JsonNull)
    put("fixAt", fixAtMs)
    put("satellites", satellitesUsed?.let { JsonPrimitive(it) } ?: JsonNull)
  }

  companion object {
    /**
     * A fix read back from [toEngineJson]. Its monotonic time is not
     * kept, so it reads as taken at boot: use it to stamp a record,
     * never to judge freshness.
     */
    fun fromEngineJson(o: JsonObject): GpsFix? {
      fun d(k: String) = o[k]?.takeIf { it !is JsonNull }?.jsonPrimitive?.doubleOrNull
      return GpsFix(
        lat = d("lat") ?: return null,
        lon = d("lon") ?: return null,
        accuracyM = d("accuracyM"),
        altitudeM = d("altitudeM"),
        altitudeAccuracyM = d("altitudeAccuracyM"),
        headingDeg = d("headingDeg"),
        speedMps = d("speedMps"),
        fixAtMs = o["fixAt"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.longOrNull ?: 0L,
        elapsedMs = 0L,
        satellitesUsed = o["satellites"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.intOrNull,
      )
    }
  }
}
