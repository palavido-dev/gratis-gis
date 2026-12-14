// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import org.gratisgis.field.core.location.GnssDetails
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.core.location.ReceiverInfo

/**
 * One fix as the engine's `gnss.parse` returns it (the same `GnssFix`
 * the web client uses). Nothing here decides anything about a fix: the
 * accuracy, the fix type and the time were all worked out by the shared
 * TypeScript parser.
 */
data class ReceiverFix(
  val lat: Double,
  val lon: Double,
  val altitudeM: Double?,
  /** GGA fix quality code: 1 GPS, 2 DGPS, 4 RTK fixed, 5 RTK float, and so on. */
  val fixType: Int,
  val satellites: Int?,
  val hdop: Double?,
  val pdop: Double?,
  val vdop: Double?,
  val correctionAgeS: Double?,
  val stationId: String?,
  val vRmsM: Double?,
  val accuracyM: Double,
  val accuracyFromReceiver: Boolean,
  val speedMps: Double?,
  val courseDeg: Double?,
  val fixAtMs: Long,
  val hRmsM: Double? = null,
) {
  /** The app-wide fix, stamped with the monotonic time it arrived at, with this receiver's own figures. */
  fun toGpsFix(arrivedElapsedMs: Long, receiverName: String = ""): GpsFix = GpsFix(
    lat = lat,
    lon = lon,
    accuracyM = accuracyM,
    altitudeM = altitudeM,
    altitudeAccuracyM = vRmsM,
    headingDeg = courseDeg,
    speedMps = speedMps,
    fixAtMs = fixAtMs,
    elapsedMs = arrivedElapsedMs,
    satellitesUsed = satellites,
    gnss = GnssDetails(
      receiver = receiverName,
      fixType = fixType,
      fixTypeLabel = FixTypes.label(fixType) ?: "",
      satellites = satellites,
      hdop = hdop,
      pdop = pdop,
      vdop = vdop,
      correctionAgeS = correctionAgeS,
      stationId = stationId,
      hRmsM = hRmsM,
      vRmsM = vRmsM,
    ),
  )

  fun toReceiverInfo(name: String, connection: String) = ReceiverInfo(
    name = name,
    connection = connection,
    fixType = fixType,
    hdop = hdop,
    pdop = pdop,
    correctionAgeS = correctionAgeS,
  )

  companion object {
    fun fromJson(o: JsonObject): ReceiverFix? {
      fun el(k: String): JsonElement? = o[k]?.takeIf { it !is JsonNull }
      fun d(k: String) = el(k)?.jsonPrimitive?.doubleOrNull
      return ReceiverFix(
        lat = d("lat") ?: return null,
        lon = d("lon") ?: return null,
        altitudeM = d("altitudeM"),
        fixType = el("fixType")?.jsonPrimitive?.intOrNull ?: return null,
        satellites = el("satellites")?.jsonPrimitive?.intOrNull,
        hdop = d("hdop"),
        pdop = d("pdop"),
        vdop = d("vdop"),
        correctionAgeS = d("correctionAgeS"),
        stationId = el("stationId")?.jsonPrimitive?.content,
        vRmsM = d("vRmsM"),
        accuracyM = d("accuracyM") ?: return null,
        accuracyFromReceiver = el("accuracyFromReceiver")?.jsonPrimitive?.content == "true",
        speedMps = d("speedMps"),
        courseDeg = d("courseDeg"),
        fixAtMs = el("fixAt")?.jsonPrimitive?.longOrNull ?: return null,
        hRmsM = d("hRmsM"),
      )
    }
  }
}

/** The label the design shows for a GGA quality code (same words as the web's FIX_TYPES). */
object FixTypes {
  /** The string resource for the label a person reads on the Location screen, or null for a code without one. */
  fun labelRes(code: Int): Int? = when (code) {
    1 -> R.string.fix_gps
    2 -> R.string.fix_dgps
    3 -> R.string.fix_pps
    4 -> R.string.fix_rtk_fixed
    5 -> R.string.fix_rtk_float
    6 -> R.string.fix_estimated
    7 -> R.string.fix_manual
    8 -> R.string.fix_simulation
    else -> null
  }

  /** The English label stored with a fix (data, not display): the same words as the web's FIX_TYPES. */
  fun label(code: Int): String? = when (code) {
    1 -> "GPS"
    2 -> "DGPS"
    3 -> "PPS"
    4 -> "RTK fixed"
    5 -> "RTK float"
    6 -> "Estimated"
    7 -> "Manual"
    8 -> "Simulation"
    else -> null
  }
}
