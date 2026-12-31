// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.capture

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.gratisgis.field.core.database.DraftEntity
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.core.engine.CallResult
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.feature.capture.PlacedFeature
import org.gratisgis.field.feature.map.ClassPreset
import java.time.Instant
import java.util.UUID

/**
 * A feature the person has placed and not yet submitted: where it is
 * and on which layer. Kept as text so it survives a tab switch, a
 * rotation and the process being recreated (`rememberSaveable`).
 */
data class PendingPlacement(
  /** The new feature's global id, also the form's draft id. */
  val id: String,
  val collectionId: String,
  val dataLayerId: String,
  val layerKey: String,
  val geometry: JsonObject,
  val fix: GpsFix?,
  /**
   * Which opening of the form this is. Every open gets its own, so the
   * form view model is never one a closed form left behind.
   */
  val openId: String = UUID.randomUUID().toString(),
  /** A related record placed from its parent's details: the parent's global id and title (see RelatedParent). */
  val parentId: String? = null,
  val parentTitle: String? = null,
  /** A code scanned to find an asset that was not there: the new feature's first barcode question starts with it. */
  val scanned: String? = null,
  /** A class tapped in the Collect list: the styling field and the value the form starts with. */
  val preset: ClassPreset? = null,
  /** Opened from a saved draft: the draft must be there to open (see FormCaptureViewModel's resumeDraft). */
  val resuming: Boolean = false,
) {
  fun toJson(): String = buildJsonObject {
    put("id", id)
    put("collectionId", collectionId)
    put("dataLayerId", dataLayerId)
    put("layerKey", layerKey)
    // Saved state crosses a Binder transaction of about 1 MB. A long streamed shape is already in the
    // form's draft by the time it could be large, so only a small one is carried here.
    put(
      "geometry",
      if (geometry.toString().length > MAX_INLINE_GEOMETRY_CHARS) {
        // Held in memory for this run; after a kill the draft has it (the form writes it when it opens).
        held[id] = geometry
        JsonObject(emptyMap())
      } else {
        geometry
      },
    )
    put("fix", fix?.toEngineJson() ?: JsonNull)
    put("openId", openId)
    if (resuming) put("resuming", true)
    parentId?.let { put("parentId", it) }
    parentTitle?.let { put("parentTitle", it) }
    scanned?.let { put("scanned", it) }
    preset?.let { put("presetField", it.field); put("presetValue", it.value) }
  }.toString()

  companion object {
    /** Past this many characters the shape stays in the draft and saved state carries only its id. */
    const val MAX_INLINE_GEOMETRY_CHARS = 20_000

    private val held = java.util.concurrent.ConcurrentHashMap<String, JsonObject>()

    /** The form is closed: the in-memory copy of a large shape is no longer needed. */
    fun release(id: String) {
      held.remove(id)
    }

    fun of(placed: PlacedFeature, collectionId: String) = PendingPlacement(
      id = placed.id,
      collectionId = collectionId,
      dataLayerId = placed.template.dataLayerId,
      layerKey = placed.template.layerKey,
      geometry = placed.geometry,
      fix = placed.fix,
      preset = placed.template.preset,
    )

    /** A saved draft, to carry on with; null when it has no place or layer to go back to. */
    fun fromDraft(d: DraftEntity): PendingPlacement? = runCatching {
      PendingPlacement(
        id = d.id,
        collectionId = d.collectionId,
        dataLayerId = d.dataLayerId!!,
        layerKey = d.layerKey!!,
        geometry = Json.parseToJsonElement(d.geometryJson!!).jsonObject,
        fix = d.gpsFixJson?.let { GpsFix.fromEngineJson(Json.parseToJsonElement(it).jsonObject) },
        resuming = true,
      )
    }.getOrNull()

    fun fromJson(text: String?): PendingPlacement? = runCatching {
      val o = Json.parseToJsonElement(text ?: return null).jsonObject
      PendingPlacement(
        id = o["id"]!!.jsonPrimitive.content,
        collectionId = o["collectionId"]!!.jsonPrimitive.content,
        dataLayerId = o["dataLayerId"]!!.jsonPrimitive.content,
        layerKey = o["layerKey"]!!.jsonPrimitive.content,
        geometry = (o["geometry"] as? JsonObject)?.takeIf { it.isNotEmpty() }
          ?: held[o["id"]!!.jsonPrimitive.content]
          ?: JsonObject(emptyMap()),
        fix = (o["fix"] as? JsonObject)?.let(GpsFix::fromEngineJson),
        openId = o["openId"]!!.jsonPrimitive.content,
        resuming = (o["resuming"] as? kotlinx.serialization.json.JsonPrimitive)?.content == "true",
        parentId = (o["parentId"] as? kotlinx.serialization.json.JsonPrimitive)?.content,
        parentTitle = (o["parentTitle"] as? kotlinx.serialization.json.JsonPrimitive)?.content,
        scanned = (o["scanned"] as? kotlinx.serialization.json.JsonPrimitive)?.content,
        preset = (o["presetField"] as? kotlinx.serialization.json.JsonPrimitive)?.content?.let { f ->
          (o["presetValue"] as? kotlinx.serialization.json.JsonPrimitive)?.content?.let { v -> ClassPreset(f, v) }
        },
      )
    }.getOrNull()
  }
}

/** The columns the server fills on a submission, as the web runtime fills them before it queues. */
object FeatureStamps {
  suspend fun submission(engine: FieldEngine, layer: LayerEntity, properties: JsonObject, userId: String): JsonObject {
    val r = engine.call(
      "feature.stamp",
      buildJsonObject {
        put("fields", Json.parseToJsonElement(layer.fieldsJson))
        put("properties", properties)
        put(
          "context",
          buildJsonObject {
            put("userId", userId)
            put("capturedAt", Instant.now().toString())
          },
        )
      },
    )
    return when (r) {
      is CallResult.Ok -> r.result.jsonObject
      is CallResult.Error -> error("${r.code}: ${r.message}")
    }
  }
}
