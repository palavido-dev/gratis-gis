// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import java.util.Locale
import kotlin.math.round
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.buildJsonObject
import org.gratisgis.field.feature.map.LatLon

/**
 * A route answered on a form: numbered stops and one way of travelling, the same answer as the web form
 * (`{ waypoints: [[lon, lat], ...], profile }`, packages/form-schema map-answers.ts). The road line between the stops,
 * its distance and time and the state of the line belong to the portal: a phone never writes them. Until the portal has
 * drawn the road, the phone shows a straight dotted line between the stops.
 */
object RouteAnswer {
  const val MIN_STOPS = 2
  const val MAX_STOPS = 10

  /** Two stops in a row closer than this are the same place (form-schema MIN_ROUTE_STOP_GAP_M). */
  const val MIN_GAP_M = 5.0

  /** The ways of travelling the portal can route, in the order they are offered. */
  val PROFILES = listOf("auto", "pedestrian", "bicycle")

  /** What the portal says about the line of a stored route. */
  enum class LineState { Pending, Engine, Straight }

  /** The portal's figures for a drawn road line. */
  data class Road(val meters: Double, val seconds: Double)

  /** The stops and travel mode of an answer, with what the portal stored beside them. */
  data class Route(val stops: List<LatLon>, val profile: String, val state: LineState?, val road: Road?, val line: List<LatLon>? = null)

  /** Older forms say driving, walking, cycling; they mean auto, pedestrian, bicycle. Anything else is not a mode. */
  fun profileOf(raw: String?): String? = when (raw) {
    "auto", "driving" -> "auto"
    "pedestrian", "walking" -> "pedestrian"
    "bicycle", "cycling" -> "bicycle"
    else -> null
  }

  /** The most stops a question allows (its own limit can only lower the portal's). */
  fun maxFor(questionMax: Int?): Int = (questionMax ?: MAX_STOPS).coerceIn(MIN_STOPS, MAX_STOPS)

  /** The fewest stops a question needs. */
  fun minFor(questionMin: Int?, max: Int): Int = (questionMin ?: MIN_STOPS).coerceIn(MIN_STOPS, max)

  /** The ways of travelling to offer: the question's own list, else all of them. */
  fun offered(profiles: List<String>): List<String> {
    val own = profiles.mapNotNull { profileOf(it) }.distinct().filter { it in PROFILES }
    return own.ifEmpty { PROFILES }
  }

  /** The way of travelling a new route starts with: the question's, if it is offered, else the first offered. */
  fun startProfile(questionProfile: String?, offered: List<String>): String =
    profileOf(questionProfile)?.takeIf { it in offered } ?: offered.first()

  /** The stops and mode a stored [answer] holds, or null when it holds no usable stops. */
  fun read(answer: JsonElement?): Route? {
    val obj = answer as? JsonObject ?: return null
    val raw = obj["waypoints"] as? JsonArray ?: return null
    val stops = raw.map { stop ->
      val c = stop as? JsonArray ?: return null
      val lon = (c.getOrNull(0) as? JsonPrimitive)?.content?.toDoubleOrNull() ?: return null
      val lat = (c.getOrNull(1) as? JsonPrimitive)?.content?.toDoubleOrNull() ?: return null
      if (!lon.isFinite() || !lat.isFinite() || lat !in -90.0..90.0 || lon !in -180.0..180.0) return null
      LatLon(lat, lon)
    }
    if (stops.isEmpty()) return null
    val profile = profileOf((obj["profile"] as? JsonPrimitive)?.content) ?: "auto"
    val state = when ((obj["routeState"] as? JsonPrimitive)?.content) {
      "pending" -> LineState.Pending
      "engine" -> LineState.Engine
      "straight" -> LineState.Straight
      else -> null
    }
    val meters = (obj["distanceMeters"] as? JsonPrimitive)?.content?.toDoubleOrNull()
    val seconds = (obj["durationSec"] as? JsonPrimitive)?.content?.toDoubleOrNull()
    val road = if (state == LineState.Engine && meters != null && seconds != null && meters.isFinite() && seconds.isFinite() && meters >= 0 && seconds >= 0) Road(meters, seconds) else null
    // The road the portal drew, to show as it is; only an engine line that holds at least two readable points.
    val line = if (road == null) null else ((obj["geometry"] as? JsonObject)?.get("coordinates") as? JsonArray)?.mapNotNull { p ->
      val c = p as? JsonArray ?: return@mapNotNull null
      val lon = (c.getOrNull(0) as? JsonPrimitive)?.content?.toDoubleOrNull() ?: return@mapNotNull null
      val lat = (c.getOrNull(1) as? JsonPrimitive)?.content?.toDoubleOrNull() ?: return@mapNotNull null
      if (lon.isFinite() && lat.isFinite()) LatLon(lat, lon) else null
    }?.takeIf { it.size >= 2 }
    return Route(stops, profile, state, road, line)
  }

  /** The answer to send: only the stops (seven decimals) and the way of travelling. Nothing the portal owns. */
  fun toAnswer(stops: List<LatLon>, profile: String): JsonObject = buildJsonObject {
    put("waypoints", buildJsonArray {
      for (s in stops) add(buildJsonArray {
        add(JsonPrimitive(round7(ShapeAnswer.wrapLon(s.lon))))
        add(JsonPrimitive(round7(s.lat)))
      })
    })
    put("profile", JsonPrimitive(profile))
  }

  /** Whether a stored answer holds exactly these stops and this mode (the portal's line then stays as it is). */
  fun sameAs(stored: Route?, stops: List<LatLon>, profile: String): Boolean =
    stored != null && stored.profile == profile && stored.stops.size == stops.size &&
      stored.stops.zip(stops).all { (a, b) -> round7(a.lat) == round7(b.lat) && round7(ShapeAnswer.wrapLon(a.lon)) == round7(ShapeAnswer.wrapLon(b.lon)) }

  /** Why [stops] cannot be sent yet, or null: the same rules as the portal's (form-schema `routeProblem`). */
  fun problem(stops: List<LatLon>, min: Int, max: Int): Problem? = when {
    stops.size < min -> Problem.TooFew
    stops.size > max -> Problem.TooMany
    stops.zipWithNext().any { (a, b) -> Measure.lengthMetres(listOf(a, b)) < MIN_GAP_M } -> Problem.SamePlace
    else -> null
  }

  enum class Problem { TooFew, TooMany, SamePlace }

  /** The straight-line length of the stops in order, in metres. */
  fun straightMeters(stops: List<LatLon>): Double = if (stops.size < 2) 0.0 else Measure.lengthMetres(stops)

  /** "4.2 km" in the person's units. */
  fun length(meters: Double, locale: Locale = Locale.getDefault()): String = Measure.formatLength(meters, locale)

  /** Minutes and hours for a drawn road's time: 12 min, 1 h 5 min. [hours] and [minutes] take the numbers. */
  fun time(seconds: Double): Pair<Int, Int> {
    val total = maxOf(1, round(seconds / 60).toInt())
    return total / 60 to total % 60
  }

  /** Moves the stop at [from] to [to] (both in range), the others keep their order. */
  fun move(stops: List<LatLon>, from: Int, to: Int): List<LatLon> {
    if (from !in stops.indices || to !in stops.indices || from == to) return stops
    val list = stops.toMutableList()
    list.add(to, list.removeAt(from))
    return list
  }

  private fun round7(v: Double): Double = round(v * 1e7) / 1e7
}
