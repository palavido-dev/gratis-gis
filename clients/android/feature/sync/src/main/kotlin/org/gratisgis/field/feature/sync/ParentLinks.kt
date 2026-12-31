// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.core.engine.FieldEngine

/**
 * The layer rules of a collection's layers, as the last download read them, kept in the `form` table
 * (no schema migration, as the related links are). Only the `link` rules are run on the device; the
 * server runs all of them. Design: plan/place-to-link-design.md.
 */
object LayerRules {
  private const val KEY_PREFIX = "layer-rules:"
  private val json = Json { ignoreUnknownKeys = true }

  fun key(collectionId: String): String = KEY_PREFIX + collectionId

  /** The map key of one layer's rules. */
  fun layerKey(dataLayerId: String, layerKey: String): String = "$dataLayerId:$layerKey"

  fun encode(rules: Map<String, JsonElement>): String = JsonObject(rules).toString()

  fun decode(text: String?): Map<String, JsonElement> =
    runCatching { (json.parseToJsonElement(text ?: return emptyMap()) as? JsonObject)?.toMap() }.getOrNull().orEmpty()

  suspend fun load(db: FieldDatabase, collectionId: String): Map<String, JsonElement> =
    decode(db.forms().get(key(collectionId))?.schemaJson)

  /**
   * Keeps this download's rules. A layer read this time replaces what was kept for it (no rules clears it);
   * a layer not read this time (its item was unreachable) keeps the rules it had.
   */
  suspend fun store(
    db: FieldDatabase,
    collectionId: String,
    read: Map<String, JsonElement>,
    now: String,
  ) {
    db.forms().upsert(entity(db, collectionId, read, now))
  }

  /** The row [store] would write, for a caller that saves it together with other rows. */
  suspend fun entity(
    db: FieldDatabase,
    collectionId: String,
    read: Map<String, JsonElement>,
    now: String,
  ): FormEntity {
    val kept = load(db, collectionId).filterKeys { it !in read.keys }
    val withRules = read.filterValues { it is JsonArray && it.isNotEmpty() }
    return FormEntity(id = key(collectionId), schemaJson = encode(kept + withRules), requiredEngineVersion = null, cachedAt = now)
  }

  /** The enabled `link` rules of a layer's rules array. */
  fun linkRules(rules: JsonElement?): List<JsonObject> =
    (rules as? JsonArray).orEmpty().mapNotNull { r ->
      val o = r as? JsonObject ?: return@mapNotNull null
      if ((o["kind"] as? JsonPrimitive)?.contentOrNull != "link") return@mapNotNull null
      if ((o["enabled"] as? JsonPrimitive)?.booleanOrNull == false) return@mapNotNull null
      o
    }

  /** The enabled `calculate` and `constraint` rules: what the device runs at save time (link rules go through [ParentLinker]). */
  fun deviceRules(rules: JsonElement?): List<JsonObject> =
    (rules as? JsonArray).orEmpty().mapNotNull { r ->
      val o = r as? JsonObject ?: return@mapNotNull null
      val kind = (o["kind"] as? JsonPrimitive)?.contentOrNull
      if (kind == "link") return@mapNotNull null
      if ((o["enabled"] as? JsonPrimitive)?.booleanOrNull == false) return@mapNotNull null
      o
    }
}

/** What the link rules made of a new record: the properties to save, and the choices still to ask. */
data class ParentLinkResult(
  val properties: JsonObject,
  val choices: List<ParentChoice>,
  /** What the parent is called, by rule id: the rule's source layer. */
  val parentNames: Map<String, String>,
)

/**
 * Runs a layer's `link` rules on the device for a record placed on the map: finds the parent the point falls
 * in from the parent features the phone holds. Port of the web `runLinkRules`; the server runs the same rules on
 * every write and has the last word, so a rule whose parents are not cached here is skipped, not guessed.
 */
class ParentLinker(private val db: FieldDatabase, private val engine: FieldEngine) {
  suspend fun apply(
    collectionId: String,
    layer: LayerEntity,
    properties: JsonObject,
    geometry: JsonElement?,
    /** Whose phone copy the parents are read from. Another person's copy is never used: the portal decides then. */
    account: org.gratisgis.field.core.database.AccountScope?,
  ): ParentLinkResult {
    val none = ParentLinkResult(properties, emptyList(), emptyMap())
    if (geometry == null || geometry is JsonNull) return none
    if (account == null || !account.hasDownloadedCopy(db.collections().get(collectionId))) return none
    val rules = LayerRules.linkRules(LayerRules.load(db, collectionId)[LayerRules.layerKey(layer.dataLayerId, layer.layerKey)])
    if (rules.isEmpty()) return none
    val layers = db.layers().forCollection(collectionId).filter { it.dataLayerId == layer.dataLayerId }
    val sources = ArrayList<JsonElement>()
    val names = HashMap<String, String>()
    val seen = HashSet<String>()
    for (rule in rules) {
      val name = (rule["source"] as? JsonPrimitive)?.contentOrNull ?: continue
      (rule["id"] as? JsonPrimitive)?.contentOrNull?.let { names[it] = name }
      if (!seen.add(name.lowercase())) continue
      // Two layers with the same label are ambiguous: skip the rule, as the portal does, and let it decide.
      val src = layers.filter { it.label.equals(name, ignoreCase = true) }.singleOrNull() ?: continue
      val features = db.features().forLayer(collectionId, src.dataLayerId, src.layerKey).mapNotNull { row ->
        val f = runCatching { Json.parseToJsonElement(row.featureJson) as? JsonObject }.getOrNull() ?: return@mapNotNull null
        buildJsonObject {
          put("id", JsonPrimitive(row.globalId))
          put("properties", f["properties"] ?: JsonObject(emptyMap()))
          put("geometry", f["geometry"] ?: JsonNull)
        }
      }
      if (features.isEmpty()) continue
      sources += buildJsonObject {
        put("name", JsonPrimitive(name))
        put("fields", JsonArray(emptyList()))
        put("rows", JsonArray(emptyList()))
        put("features", JsonArray(features))
      }
    }
    if (sources.isEmpty()) return none
    val result = engine.callOrThrow(
      "rules.apply",
      buildJsonObject {
        put("rules", JsonArray(rules))
        put("fields", Json.parseToJsonElement(layer.fieldsJson))
        DeviceRuleRunner.parentKeyOf(db, collectionId, layer)?.let { put("parentKeyColumn", JsonPrimitive(it)) }
        put("properties", properties)
        put("operation", JsonPrimitive("create"))
        put("geometry", geometry)
        put("sources", JsonArray(sources))
        // The org's zone as last learned (kept by the rule list refresh), so a date agrees with the portal's.
        FormRuleListStore(db).get(RuleLists.timeZoneKey(layer.dataLayerId))?.let { put("timeZone", JsonPrimitive(it)) }
      },
    ) as? JsonObject ?: return none
    val next = result["properties"] as? JsonObject ?: properties
    return ParentLinkResult(next, ParentChoices.read(result["needsChoice"]), names)
  }
}
