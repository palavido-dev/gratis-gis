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
  /** What an external receiver reported alongside the fix; null for the phone's own GPS. */
  val gnss: GnssDetails? = null,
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
    // The shared engine names the source from these: a receiver's details mean an external receiver,
    // none mean the phone's own GPS. Nothing here decides what gets stamped.
    if (gnss != null) put("gnss", gnss.toEngineJson()) else put("sourceType", "device-gnss")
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
        gnss = (o["gnss"] as? JsonObject)?.let { GnssDetails.fromEngineJson(it) },
      )
    }
  }
}

/** An external receiver's own figures for one fix: the engine's `GpsGnssDetails`. */
data class GnssDetails(
  val receiver: String,
  /** GGA fix quality code (Esri's esrignss_fixtype). */
  val fixType: Int,
  val fixTypeLabel: String,
  val satellites: Int? = null,
  val hdop: Double? = null,
  val pdop: Double? = null,
  val vdop: Double? = null,
  val correctionAgeS: Double? = null,
  val stationId: String? = null,
  val hRmsM: Double? = null,
  val vRmsM: Double? = null,
) {
  fun toEngineJson(): JsonObject = buildJsonObject {
    put("receiver", receiver)
    put("fixType", fixType)
    put("fixTypeLabel", fixTypeLabel)
    fun num(k: String, v: Number?) = put(k, v?.let { JsonPrimitive(it) } ?: JsonNull)
    num("satellites", satellites)
    num("hdop", hdop)
    num("pdop", pdop)
    num("vdop", vdop)
    num("correctionAgeS", correctionAgeS)
    put("stationId", stationId?.let { JsonPrimitive(it) } ?: JsonNull)
    num("hRmsM", hRmsM)
    num("vRmsM", vRmsM)
  }

  companion object {
    fun fromEngineJson(o: JsonObject): GnssDetails? {
      fun d(k: String) = o[k]?.takeIf { it !is JsonNull }?.jsonPrimitive?.doubleOrNull
      return GnssDetails(
        receiver = o["receiver"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.content ?: return null,
        fixType = o["fixType"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.intOrNull ?: return null,
        fixTypeLabel = o["fixTypeLabel"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.content ?: "",
        satellites = o["satellites"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.intOrNull,
        hdop = d("hdop"),
        pdop = d("pdop"),
        vdop = d("vdop"),
        correctionAgeS = d("correctionAgeS"),
        stationId = o["stationId"]?.takeIf { it !is JsonNull }?.jsonPrimitive?.content,
        hRmsM = d("hRmsM"),
        vRmsM = d("vRmsM"),
      )
    }
  }
}
