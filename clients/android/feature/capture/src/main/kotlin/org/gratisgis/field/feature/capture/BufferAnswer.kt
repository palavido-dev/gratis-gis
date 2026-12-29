// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import java.util.Locale
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.atan2
import kotlin.math.asin
import kotlin.math.cos
import kotlin.math.exp
import kotlin.math.ln
import kotlin.math.max
import kotlin.math.min
import kotlin.math.round
import kotlin.math.sin
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import org.gratisgis.field.feature.map.LatLon

/**
 * An area buffer answered on a form: one point and a distance in metres. The same answer as the web form
 * (`{ input: Point, distanceMeters }`, packages/form-schema map-answers.ts); the portal draws the stored polygon when
 * the record is saved, so the circle this phone shows is only a preview ("about").
 */
object BufferAnswer {
  /** The widest buffer the portal draws, in metres (a question's own limit can only lower it). */
  const val MAX_DISTANCE_M = 100_000.0
  private const val EARTH_RADIUS_M = 6_371_008.8
  private const val FEET = 0.3048

  /** A point and how far the area reaches around it. */
  data class Buffer(val point: LatLon, val meters: Double)

  /** The widest distance a question allows. */
  fun maxFor(questionMax: Double?): Double =
    min(MAX_DISTANCE_M, if (questionMax != null && questionMax > 0) questionMax else MAX_DISTANCE_M)

  /** The distance a new buffer starts at: the question's default, else 100 m, within 1 and [max]. */
  fun startFor(default: Double?, limit: Double): Double =
    (if (default != null && default > 0) default else 100.0).coerceIn(1.0, limit)

  /** The point and distance a stored [answer] holds, or null when it holds no usable pair. */
  fun read(answer: JsonElement?): Buffer? {
    val obj = answer as? JsonObject ?: return null
    val input = obj["input"] as? JsonObject ?: return null
    if ((input["type"] as? JsonPrimitive)?.content != "Point") return null
    val c = input["coordinates"] as? JsonArray ?: return null
    val lon = (c.getOrNull(0) as? JsonPrimitive)?.content?.toDoubleOrNull() ?: return null
    val lat = (c.getOrNull(1) as? JsonPrimitive)?.content?.toDoubleOrNull() ?: return null
    val meters = (obj["distanceMeters"] as? JsonPrimitive)?.content?.toDoubleOrNull() ?: return null
    if (!lon.isFinite() || !lat.isFinite() || !meters.isFinite() || meters <= 0) return null
    return Buffer(LatLon(lat, lon), meters)
  }

  /** The answer for [buffer]: coordinates to seven decimals, the distance to a tenth of a metre. Nothing the portal owns. */
  fun toAnswer(buffer: Buffer): JsonObject = buildJsonObject {
    put("input", buildJsonObject {
      put("type", JsonPrimitive("Point"))
      put("coordinates", buildJsonArray {
        add(JsonPrimitive(round7(ShapeAnswer.wrapLon(buffer.point.lon))))
        add(JsonPrimitive(round7(buffer.point.lat)))
      })
    })
    put("distanceMeters", JsonPrimitive(round(buffer.meters * 10) / 10))
  }

  /**
   * Whether a circle of [meters] around [point] cannot be drawn as one ring (it reaches a pole or crosses the 180 degree
   * line): the same test as the portal's (form-schema `bufferDrawProblem`), so a buffer it would refuse is flagged here.
   */
  fun cannotDraw(point: LatLon, meters: Double): Boolean {
    if (!(point.lon.isFinite() && point.lat.isFinite() && meters.isFinite()) || meters <= 0) return false
    val d = meters / EARTH_RADIUS_M
    if (abs(point.lat) + d * 180 / PI >= 90) return true
    val rad = PI / 180
    val lat1 = point.lat * rad
    for (i in 0 until 64) {
      val bearing = 2 * PI * i / 64
      val lat2 = asin(sin(lat1) * cos(d) + cos(lat1) * sin(d) * cos(bearing))
      val lon2 = point.lon * rad + atan2(sin(bearing) * sin(d) * cos(lat1), cos(d) - sin(lat1) * sin(lat2))
      val deg = lon2 / rad
      if (deg < -180 || deg > 180) return true
    }
    return false
  }

  /** The outline of the preview circle, open (the map closes it). */
  fun previewRing(buffer: Buffer, steps: Int = 64): List<LatLon> {
    val rad = PI / 180
    val d = buffer.meters / EARTH_RADIUS_M
    val lat1 = buffer.point.lat * rad
    val lon1 = buffer.point.lon * rad
    return (0 until steps).map { i ->
      val b = 2 * PI * i / steps
      val lat2 = asin(sin(lat1) * cos(d) + cos(lat1) * sin(d) * cos(b))
      val lon2 = lon1 + atan2(sin(b) * sin(d) * cos(lat1), cos(d) - sin(lat1) * sin(lat2))
      LatLon(lat2 / rad, lon2 / rad)
    }
  }

  /** A slider position from 0 to 1 on a log scale, so 5 m is as easy to set as 5 km. */
  fun sliderOf(meters: Double, limit: Double): Float =
    if (limit <= 1) 1f else (ln(max(1.0, meters)) / ln(limit)).coerceIn(0.0, 1.0).toFloat()

  /** The distance a slider position stands for, in tidy steps (whole metres under 100, then 5, 50 and 500). */
  fun metersAt(position: Float, limit: Double, imperial: Boolean = false): Double {
    val unit = if (imperial) FEET else 1.0
    val v = exp(position * ln(max(1.0, limit))) / unit
    val step = if (v < 100) 1.0 else if (v < 1000) 5.0 else if (v < 10_000) 50.0 else 500.0
    return (round(round(v / step) * step * unit * 10) / 10).coerceIn(1.0, limit)
  }

  /**
   * The one distance a question that locks its distance allows (to 0.1 m), or null when it is free: the default (100 m
   * with none) kept within 1 m and the widest distance. The portal holds a changed answer to exactly this.
   */
  fun lockedMeters(lock: Boolean, default: Double?, questionMax: Double?): Double? {
    if (!lock) return null
    val d = if (default != null && default > 0) default else 100.0
    return round(d.coerceIn(1.0, maxFor(questionMax)) * 10) / 10
  }

  /** Why a distance changed when a point was placed: the question fixes it, or lowered its maximum below it. */
  enum class Note { Locked, AtMost }

  /** The distance a point is placed with, and why it changed from [current] when it did. */
  data class Placement(val meters: Double, val note: Note?)

  /** Placing the point keeps the distance, unless the question fixes it or lowered its maximum since. */
  fun placement(current: Double, locked: Double?, limit: Double): Placement = when {
    locked != null -> Placement(locked, if (round(current * 10) / 10 != locked) Note.Locked else null)
    current > limit -> Placement(limit, Note.AtMost)
    else -> Placement(current, null)
  }

  /** A typed distance in metres (feet when [imperial]), within 1 m and [limit]; [clamped] says if it was pulled in. */
  data class Typed(val meters: Double, val clamped: Boolean)

  /** What a typed distance means, or null when it is no distance (empty, text, zero or less). */
  fun parseDistance(text: String, imperial: Boolean, limit: Double): Typed? {
    val n = text.trim().replace(',', '.').toDoubleOrNull() ?: return null
    if (!n.isFinite() || n <= 0) return null
    val m = round(n * (if (imperial) FEET else 1.0) * 10) / 10
    return when {
      m > limit -> Typed(limit, true)
      m < 1 -> Typed(1.0, true)
      else -> Typed(m, false)
    }
  }

  /** The distance in the unit shown as plain text for the box: whole feet, or metres to a tenth. */
  fun shown(meters: Double, imperial: Boolean): String =
    if (imperial) round(meters / FEET).toLong().toString() else (round(meters * 10) / 10).let { if (it == round(it)) it.toLong().toString() else it.toString() }

  /** "About 150 m" in the person's units. */
  fun about(meters: Double, locale: Locale = Locale.getDefault()): String = Measure.formatLength(meters, locale)

  private fun round7(v: Double): Double = round(v * 1e7) / 1e7
}
