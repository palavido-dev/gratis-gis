// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.capture

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.core.engine.CallResult
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.feature.capture.FieldEnginePlacement
import org.gratisgis.field.feature.capture.PlacedFeature
import org.gratisgis.field.feature.sync.FeatureEdit
import org.gratisgis.field.feature.sync.FeatureQueue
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
  val dataLayerId: String,
  val layerKey: String,
  val geometry: JsonObject,
  val fix: GpsFix?,
) {
  fun toJson(): String = buildJsonObject {
    put("id", id)
    put("dataLayerId", dataLayerId)
    put("layerKey", layerKey)
    put("geometry", geometry)
    put("fix", fix?.toEngineJson() ?: JsonNull)
  }.toString()

  companion object {
    fun of(placed: PlacedFeature) = PendingPlacement(
      id = UUID.randomUUID().toString(),
      dataLayerId = placed.template.dataLayerId,
      layerKey = placed.template.layerKey,
      geometry = placed.geometry,
      fix = placed.fix,
    )

    fun fromJson(text: String?): PendingPlacement? = runCatching {
      val o = Json.parseToJsonElement(text ?: return null).jsonObject
      PendingPlacement(
        id = o["id"]!!.jsonPrimitive.content,
        dataLayerId = o["dataLayerId"]!!.jsonPrimitive.content,
        layerKey = o["layerKey"]!!.jsonPrimitive.content,
        geometry = o["geometry"]!!.jsonObject,
        fix = (o["fix"] as? JsonObject)?.let(GpsFix::fromEngineJson),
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

/**
 * Queue a placed feature on a layer that has no bound form, with no
 * attributes beyond what the server stamps and the GPS columns. The
 * layer's own required fields may make the server refuse it; that
 * lands in the Outbox like any rejected row.
 */
suspend fun queuePlacedWithoutForm(
  app: FieldApplication,
  collectionId: String,
  layer: LayerEntity,
  placement: PendingPlacement,
) {
  val account = app.accountScope() ?: error("Signed out. Sign in to add features.")
  val engine = app.engine.await()
  val stamped = FeatureStamps.submission(engine, layer, JsonObject(emptyMap()), account.userId)
  val withGps = FieldEnginePlacement { engine }.stampGps(layer.fieldsJson, stamped, placement.geometry, placement.fix)
  FeatureQueue(app.db, engine).enqueue(
    FeatureEdit(
      collectionId = collectionId,
      op = "insert",
      dataLayerId = layer.dataLayerId,
      layerKey = layer.layerKey,
      globalId = placement.id,
      geometry = placement.geometry,
      properties = withGps,
      schemaHash = layer.schemaHash,
      ownerUserId = account.userId,
      portal = account.portal,
    ),
  )
}
