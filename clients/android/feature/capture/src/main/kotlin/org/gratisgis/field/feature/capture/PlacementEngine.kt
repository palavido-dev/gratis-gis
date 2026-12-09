// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.gratisgis.field.core.engine.CallResult
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.feature.map.GeometryKind

/** The GPS accuracy rule's answer (contract: plan/gps-accuracy-contract.md), computed by the shared engine. */
data class FixVerdict(
  /** The requirement in force: the stricter of the collection's and the device's, null when there is none. */
  val requiredM: Double?,
  /** The fix meets the requirement (or there is none). */
  val ok: Boolean,
  /** The point should be flagged `gps_below_requirement`. */
  val flag: Boolean,
) {
  companion object {
    val NoRequirement = FixVerdict(requiredM = null, ok = true, flag = false)
  }
}

/**
 * The decisions capture asks the shared engine, so no geometry or
 * GPS-stamp rule lives in Kotlin: is the placed geometry fit to save,
 * and which of the layer's GPS columns does the fix fill.
 */
interface PlacementEngine {
  /** Problems with [geometry] for a layer of [kind]; empty means fit to save. */
  suspend fun validate(geometry: JsonObject, kind: GeometryKind): List<GeometryProblem>

  /**
   * [properties] with the layer's GPS metadata columns filled from [fix]
   * (accuracy, altitude, satellites, fix time, source) when [geometry] is
   * a point placed at that fix. A value already in [properties] wins.
   */
  suspend fun stampGps(
    fieldsJson: String,
    properties: JsonObject,
    geometry: JsonElement?,
    fix: GpsFix?,
    /** The requirement in force; when set, the layer's `gps_below_requirement` column is stamped. */
    requiredAccuracyM: Double? = null,
  ): JsonObject

  /**
   * Judge a fix of [accuracyM] against the stricter of the collection's [collectionM] and the device's [userM].
   * [accuracyM] null means no fix although one was intended.
   */
  suspend fun judge(accuracyM: Double?, collectionM: Double?, userM: Double?): FixVerdict =
    FixVerdict.NoRequirement
}

/** [PlacementEngine] over the QuickJS engine. [engine] is awaited on each call. */
class FieldEnginePlacement(private val engine: suspend () -> FieldEngine) : PlacementEngine {
  private val json = Json { ignoreUnknownKeys = true }

  override suspend fun validate(geometry: JsonObject, kind: GeometryKind): List<GeometryProblem> {
    val r = engine().call(
      "geometry.validate",
      buildJsonObject {
        put("geometry", geometry)
        put("expected", Geometries.engineName(kind))
      },
    )
    val result = ok(r).jsonObject
    if (result["ok"]?.jsonPrimitive?.content == "true") return emptyList()
    return (result["problems"]?.jsonArray ?: JsonArray(emptyList())).map { p ->
      val o = p.jsonObject
      GeometryProblem(
        code = o["code"]?.jsonPrimitive?.content ?: "unknown",
        need = o["need"]?.jsonPrimitive?.intOrNull,
        have = o["have"]?.jsonPrimitive?.intOrNull,
      )
    }
  }

  override suspend fun stampGps(
    fieldsJson: String,
    properties: JsonObject,
    geometry: JsonElement?,
    fix: GpsFix?,
    requiredAccuracyM: Double?,
  ): JsonObject {
    if (fix == null) return properties
    val r = engine().call(
      "feature.stampGps",
      buildJsonObject {
        put("fields", json.parseToJsonElement(fieldsJson))
        put("properties", properties)
        put("geometry", geometry ?: JsonNull)
        put("fix", fix.toEngineJson())
        put("requiredAccuracyM", requiredAccuracyM?.let { JsonPrimitive(it) } ?: JsonNull)
      },
    )
    return ok(r).jsonObject
  }

  override suspend fun judge(accuracyM: Double?, collectionM: Double?, userM: Double?): FixVerdict {
    fun num(v: Double?) = v?.let { JsonPrimitive(it) } ?: JsonNull
    val r = engine().call(
      "gps.accuracy",
      buildJsonObject {
        put("accuracyM", num(accuracyM))
        put("collectionM", num(collectionM))
        put("userM", num(userM))
      },
    )
    val o = ok(r).jsonObject
    return FixVerdict(
      requiredM = (o["requiredM"] as? JsonPrimitive)?.content?.toDoubleOrNull(),
      ok = o["ok"]?.jsonPrimitive?.content == "true",
      flag = o["flag"]?.jsonPrimitive?.content == "true",
    )
  }

  private fun ok(r: CallResult): JsonElement = when (r) {
    is CallResult.Ok -> r.result
    is CallResult.Error -> error("${r.code}: ${r.message}")
  }
}
