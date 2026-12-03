// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.device.gnss

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.gratisgis.field.core.engine.CallResult
import org.gratisgis.field.core.engine.FieldEngine

/** What a batch of NMEA lines made of. */
data class DecodeResult(
  val fixes: List<ReceiverFix>,
  /** GGA lines that held no fix (quality 0): connected, but no sky. */
  val noFix: Int,
  /** Lines dropped for a bad checksum. */
  val rejected: Int,
)

/** Reads NMEA lines into fixes. The one implementation runs the shared parser in the engine bundle. */
interface NmeaDecoder {
  suspend fun decode(lines: List<String>, nowMs: Long): DecodeResult

  /** Forget what earlier lines said (a new connection). */
  fun reset()
}

/**
 * Calls `gnss.parse` in the field engine, so the phone reads receiver
 * output with the very code the web client does. Each call is stateless
 * in the engine; the parser state it returns (the latest GSA, GST and
 * RMC values) is carried here between batches.
 */
class EngineNmeaDecoder(private val engine: FieldEngine) : NmeaDecoder {

  @Volatile
  private var state: JsonElement = JsonNull

  override fun reset() {
    state = JsonNull
  }

  override suspend fun decode(lines: List<String>, nowMs: Long): DecodeResult {
    if (lines.isEmpty()) return DecodeResult(emptyList(), 0, 0)
    val args = buildJsonObject {
      put("lines", JsonArray(lines.map { JsonPrimitive(it) }))
      put("state", state)
      put("nowMs", nowMs)
    }
    return when (val r = engine.call("gnss.parse", args)) {
      is CallResult.Error -> throw IllegalStateException("gnss.parse failed: ${r.code}: ${r.message}")
      is CallResult.Ok -> {
        val o: JsonObject = r.result.jsonObject
        state = o["state"] ?: JsonNull
        DecodeResult(
          fixes = o["fixes"]?.jsonArray.orEmpty().mapNotNull { ReceiverFix.fromJson(it.jsonObject) },
          noFix = o["noFix"]?.jsonPrimitive?.int ?: 0,
          rejected = o["rejected"]?.jsonPrimitive?.int ?: 0,
        )
      }
    }
  }
}
