// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.network

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/** The ways to trace. [wire] is the name the engine uses. */
enum class TraceMode(val wire: String) {
  ShutOff("isolate"),
  Connected("connected"),
  Upstream("upstream"),
  Downstream("downstream"),
}

/** A valve in an answer: where it is and what to call it. */
data class TraceValve(val id: String, val lon: Double, val lat: Double)

/** Something to check before a crew goes out. */
sealed interface TraceWarning {
  val valveId: String
  /** Where the valve is, when the engine said, so a warning can be shown on the map. */
  val lon: Double?
  val lat: Double?
  data class Ambiguous(override val valveId: String, override val lon: Double? = null, override val lat: Double? = null) : TraceWarning
  data class EndOfLineGap(
    override val valveId: String,
    val distanceMetres: Double,
    override val lon: Double? = null,
    override val lat: Double? = null,
  ) : TraceWarning
}

sealed interface TraceOutcome {
  data class Found(
    val mode: TraceMode,
    val pipeCount: Int,
    val lengthMetres: Double,
    val toClose: List<TraceValve>,
    val widenedAcross: List<TraceValve>,
    val alreadyClosed: List<TraceValve>,
    val endOfLine: List<TraceValve>,
    val warnings: List<TraceWarning>,
    /** GeoJSON text of the stretches of pipe in the answer. */
    val highlight: String,
  ) : TraceOutcome

  /** Nothing to trace from that spot: no pipe within reach. */
  data object NoPipe : TraceOutcome

  /** The engine could not answer (a water network asked for a direction, or an unknown pipe). */
  data object Failed : TraceOutcome
}

/** The request the engine takes for a tap at [lat], [lon]. */
fun traceRequest(
  mode: TraceMode,
  lat: Double,
  lon: Double,
  reachMetres: Double? = null,
  brokenValves: Collection<String> = emptyList(),
): JsonObject = buildJsonObject {
  put("kind", mode.wire)
  if (reachMetres != null) put("reach", reachMetres)
  if (brokenValves.isNotEmpty()) put("brokenValves", JsonArray(brokenValves.map { JsonPrimitive(it) }))
  put(
    "at",
    buildJsonObject {
      put(
        "point",
        buildJsonObject {
          put("lon", lon)
          put("lat", lat)
        },
      )
    },
  )
}

/** Turn the engine's answer for a trace into what the screen shows. */
fun parseTrace(mode: TraceMode, answer: JsonElement): TraceOutcome {
  val obj = answer as? JsonObject ?: return TraceOutcome.Failed
  if ((obj["ok"] as? JsonPrimitive)?.content != "true") {
    return if ((obj["reason"] as? JsonPrimitive)?.content == "noPipeNearby") TraceOutcome.NoPipe else TraceOutcome.Failed
  }
  val r = obj["result"] as? JsonObject ?: return TraceOutcome.Failed
  fun num(key: String): Double = (r[key] as? JsonPrimitive)?.content?.toDoubleOrNull() ?: 0.0
  fun valves(key: String): List<TraceValve> = (r[key] as? JsonArray).orEmpty().mapNotNull { v ->
    val o = v as? JsonObject ?: return@mapNotNull null
    TraceValve(
      id = (o["id"] as? JsonPrimitive)?.content ?: return@mapNotNull null,
      lon = (o["lon"] as? JsonPrimitive)?.content?.toDoubleOrNull() ?: return@mapNotNull null,
      lat = (o["lat"] as? JsonPrimitive)?.content?.toDoubleOrNull() ?: return@mapNotNull null,
    )
  }
  val warnings = (r["warnings"] as? JsonArray).orEmpty().mapNotNull { w ->
    val o = w as? JsonObject ?: return@mapNotNull null
    val id = (o["valveId"] as? JsonPrimitive)?.content ?: return@mapNotNull null
    val lon = (o["lon"] as? JsonPrimitive)?.content?.toDoubleOrNull()
    val lat = (o["lat"] as? JsonPrimitive)?.content?.toDoubleOrNull()
    when ((o["kind"] as? JsonPrimitive)?.content) {
      "ambiguousValve" -> TraceWarning.Ambiguous(id, lon, lat)
      "endOfLineGap" -> TraceWarning.EndOfLineGap(id, (o["distance"] as? JsonPrimitive)?.content?.toDoubleOrNull() ?: 0.0, lon, lat)
      else -> null
    }
  }
  return TraceOutcome.Found(
    mode = mode,
    pipeCount = (r["pipeIds"] as? JsonArray)?.size ?: 0,
    lengthMetres = num("lengthMetres"),
    toClose = valves("valvesToClose"),
    widenedAcross = valves("widenedAcross"),
    alreadyClosed = valves("alreadyClosed"),
    endOfLine = valves("endOfLine"),
    warnings = warnings,
    highlight = (r["highlight"] ?: JsonObject(emptyMap())).toString(),
  )
}

/**
 * The number each valve has for the crew, kept steady while the same spot is worked. A valve keeps its number when
 * another is marked "will not turn" and the answer changes (it may move to another list, but "valve 3" is still the
 * same valve); valves seen for the first time take the next free numbers, in list order. Start again from an empty map
 * for a new spot or a different kind of trace.
 */
fun nextValveNumbers(prev: Map<String, Int>, f: TraceOutcome.Found): Map<String, Int> {
  val out = prev.toMutableMap()
  var n = out.values.maxOrNull() ?: 0
  for (list in listOf(f.toClose, f.endOfLine, f.widenedAcross, f.alreadyClosed)) {
    for (v in list) if (v.id !in out) out[v.id] = ++n
  }
  return out
}
