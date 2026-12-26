// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.core.engine.FieldEngine
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.network.PortalError
import org.gratisgis.field.core.network.RuleListsAnswer
import java.time.Instant

/** What a pick list fetch came to. */
sealed interface PickListFetch {
  data class Found(val data: JsonObject) : PickListFetch

  /** 403 or 404: no access, or gone. The rule is skipped and nothing is kept. */
  data object Gone : PickListFetch

  /** Slow, offline or failed: whatever is cached stands. */
  data object Unavailable : PickListFetch
}

/** The portal calls the rule pick lists need, so the logic can be tested without a network. */
interface RuleListApi {
  /** The portal's answer (names to pick lists per layer, and the org's time zone), or null when it did not answer. */
  suspend fun ruleLists(dataLayerId: String, layerKey: String?): RuleListsAnswer?

  suspend fun pickList(id: String): PickListFetch
}

/** [RuleListApi] over the portal, each call capped so a save never hangs on weak signal. */
class PortalRuleListApi(private val portal: PortalClient, private val timeoutMs: Long = RULE_LIST_FETCH_TIMEOUT_MS) : RuleListApi {
  override suspend fun ruleLists(dataLayerId: String, layerKey: String?): RuleListsAnswer? =
    withTimeoutOrNull(timeoutMs) { portal.getRuleLists(dataLayerId, layerKey) }

  override suspend fun pickList(id: String): PickListFetch = try {
    val data = withTimeoutOrNull(timeoutMs) { portal.getItem(id).data }
    if (data == null) PickListFetch.Unavailable else PickListFetch.Found(data)
  } catch (e: kotlin.coroutines.cancellation.CancellationException) {
    throw e
  } catch (e: PortalError.NotFound) {
    PickListFetch.Gone
  } catch (e: PortalError.Auth) {
    if (e.status == 403) PickListFetch.Gone else PickListFetch.Unavailable
  } catch (e: Throwable) {
    PickListFetch.Unavailable
  }

  companion object {
    const val RULE_LIST_FETCH_TIMEOUT_MS = 2000L
  }
}

/** Where the rule pick lists are kept: one row per (data layer, layer key, lower-case name). */
interface RuleListStore {
  suspend fun get(key: String): String?
  suspend fun put(key: String, json: String)
  suspend fun delete(key: String)
  suspend fun withPrefix(prefix: String): List<Pair<String, String>>
}

/** The rule pick lists in the `form` table, as the pick lists themselves are (no schema migration). */
class FormRuleListStore(private val db: FieldDatabase) : RuleListStore {
  override suspend fun get(key: String): String? = db.forms().get(key)?.schemaJson
  override suspend fun put(key: String, json: String) {
    db.forms().upsert(FormEntity(id = key, schemaJson = json, requiredEngineVersion = null, cachedAt = Instant.now().toString()))
  }
  override suspend fun delete(key: String) = db.forms().delete(key)
  override suspend fun withPrefix(prefix: String): List<Pair<String, String>> =
    db.forms().withPrefix(prefix).map { it.id to it.schemaJson }
}

object RuleLists {
  /** The least engine that runs calculation and check rules. */
  const val MIN_ENGINE_VERSION = 9
  private const val KEY_PREFIX = "rulelist:"
  private val json = Json { ignoreUnknownKeys = true }

  fun prefix(dataLayerId: String, layerKey: String): String = "$KEY_PREFIX$dataLayerId:$layerKey:"

  /** The org's time zone as the portal last said it for a data layer, kept for offline use. */
  fun timeZoneKey(dataLayerId: String): String = "ruletz:$dataLayerId"

  /**
   * The key a rule's pick list is cached under: the layer and the name the rule uses, never the name alone, because
   * two layers may use one name for different lists.
   */
  fun key(dataLayerId: String, layerKey: String, name: String): String = prefix(dataLayerId, layerKey) + name.lowercase()

  /** One entry as the flat row a rule reads. Port of `pickListRuleRow`: own, declared columns only. */
  fun ruleRow(entry: JsonObject, columns: List<String>): JsonObject = buildJsonObject {
    put("code", entry["code"] ?: JsonNull)
    put("label", entry["label"] ?: JsonNull)
    // Present (even null) when the entry has the key, as the web builds it; absent when it has none.
    entry["description"]?.let { put("description", it) }
    val values = entry["values"] as? JsonObject
    for (c in columns) {
      val v = values?.get(c) as? JsonPrimitive
      put(c, JsonPrimitive(if (v != null && v.isString) v.content else ""))
    }
  }

  /** A pick list's data as the rule source the engine reads. Port of `ruleSourceFromPickList`. */
  fun source(name: String, data: JsonObject): JsonObject {
    val columns = (data["columns"] as? JsonArray).orEmpty().mapNotNull { ((it as? JsonObject)?.get("key") as? JsonPrimitive)?.contentOrNull }
    val keys = linkedSetOf("code", "label", "description").also { it.addAll(columns) }
    val entries = (data["entries"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
    return buildJsonObject {
      put("name", JsonPrimitive(name))
      put(
        "fields",
        JsonArray(keys.map { k -> buildJsonObject { put("name", JsonPrimitive(k)); put("type", JsonPrimitive("string")) } }),
      )
      put("rows", JsonArray(entries.map { ruleRow(it, columns) }))
    }
  }

  fun encode(name: String, pickListId: String, data: JsonObject): String =
    buildJsonObject {
      put("name", JsonPrimitive(name))
      put("pickListId", JsonPrimitive(pickListId))
      put("data", data)
    }.toString()

  /** The source a cached row holds, or null when it cannot be read. */
  fun decodeSource(text: String): JsonObject? {
    val o = runCatching { json.parseToJsonElement(text) as? JsonObject }.getOrNull() ?: return null
    val name = (o["name"] as? JsonPrimitive)?.contentOrNull ?: return null
    val data = o["data"] as? JsonObject ?: return null
    return source(name, data)
  }
}

/**
 * The pick lists a layer's calculation and check rules read, on the device. Online the portal says which list each
 * name means (resolved as the layer's owner), each list is fetched with a short cap and a fresh copy written back;
 * anything slow or failed falls back to the copy cached at download time. A name the portal found no list for, or a
 * list this person may not read or that is gone, drops its cached copy for good and the rule is skipped (the portal
 * applies it at sync). A list changed or deleted since the last fetch may still be used offline: the one accepted
 * difference from the portal. Port of `loadRuleSources` (device-rule-sources.ts).
 */
class DeviceRuleSources(private val api: RuleListApi?, private val store: RuleListStore) {

  /** Refresh the cached lists of [layerKeys] of one data layer item. Returns the rules' pick lists that could not be read. */
  suspend fun refresh(dataLayerId: String, layerKeys: Collection<String>): List<String> {
    val api = api ?: return emptyList()
    val answer = api.ruleLists(dataLayerId, if (layerKeys.size == 1) layerKeys.single() else null) ?: return emptyList()
    val problems = mutableListOf<String>()
    val fetched = HashMap<String, PickListFetch>()
    // Kept last-known for offline: a date a rule fills there must use the zone the portal will use at sync.
    answer.timeZone?.takeIf { it.isNotEmpty() }?.let { store.put(RuleLists.timeZoneKey(dataLayerId), it) }
    for (layerKey in layerKeys) {
      val byName = answer.lists[layerKey].orEmpty()
      // A cached name the portal no longer lists for this layer is dropped too: never keep a guess the portal gave up.
      val listed = byName.keys.map { it.lowercase() }.toSet()
      for ((cachedKey, _) in store.withPrefix(RuleLists.prefix(dataLayerId, layerKey))) {
        if (cachedKey.removePrefix(RuleLists.prefix(dataLayerId, layerKey)) !in listed) store.delete(cachedKey)
      }
      for ((name, id) in byName) {
        val key = RuleLists.key(dataLayerId, layerKey, name)
        if (id == null) {
          // The portal found no pick list for this name: never use a cached guess, here or offline later.
          store.delete(key)
          continue
        }
        when (val r = fetched.getOrPut(id) { api.pickList(id) }) {
          is PickListFetch.Found -> store.put(key, RuleLists.encode(name, id, r.data))
          PickListFetch.Gone -> store.delete(key)
          PickListFetch.Unavailable -> problems += "rule list ${id.take(8)}"
        }
      }
    }
    return problems
  }

  /** The rule sources and time zone of one layer: refreshed when the portal answers, else as cached. */
  suspend fun load(dataLayerId: String, layerKey: String): RuleInputs {
    refresh(dataLayerId, listOf(layerKey))
    return RuleInputs(
      JsonArray(store.withPrefix(RuleLists.prefix(dataLayerId, layerKey)).mapNotNull { RuleLists.decodeSource(it.second) }),
      store.get(RuleLists.timeZoneKey(dataLayerId))?.takeIf { it.isNotEmpty() },
    )
  }
}

/** What a rules call needs besides the record: the pick list sources, and the org's time zone (null when never learned: UTC). */
data class RuleInputs(val sources: JsonArray, val timeZone: String?)

/** What running a layer's calculation and check rules on a record came to. */
data class DeviceRulesResult(
  val properties: JsonObject,
  /** Blocking checks that failed, in plain words. The save is refused. */
  val blocked: List<String>,
  /** Warn checks. Not shown yet, as on the web. */
  val warnings: List<String>,
)

/**
 * Runs a layer's `calculate` and `constraint` rules on a record being saved, from the pick lists the phone holds. The
 * portal runs the same rules on every write and has the last word; this lets the collector see the result, and be
 * refused by a check, with no signal. Port of `runDeviceRules` (device-rules.ts); `link` rules go through [ParentLinker].
 */
class DeviceRuleRunner(
  private val db: FieldDatabase,
  private val engine: FieldEngine,
  private val sources: DeviceRuleSources,
) {
  suspend fun apply(
    collectionId: String,
    layer: LayerEntity,
    properties: JsonObject,
    operation: String,
    changedFields: Collection<String>? = null,
  ): DeviceRulesResult {
    val none = DeviceRulesResult(properties, emptyList(), emptyList())
    // An older engine does not know rules: leave everything to the portal.
    if (engine.info.engineVersion < RuleLists.MIN_ENGINE_VERSION) return none
    val rules = LayerRules.deviceRules(LayerRules.load(db, collectionId)[LayerRules.layerKey(layer.dataLayerId, layer.layerKey)])
    if (rules.isEmpty()) return none
    val inputs = sources.load(layer.dataLayerId, layer.layerKey)
    val result = engine.callOrThrow(
      "rules.apply",
      buildJsonObject {
        put("rules", JsonArray(rules))
        put("fields", Json.parseToJsonElement(layer.fieldsJson))
        parentKeyOf(db, collectionId, layer)?.let { put("parentKeyColumn", JsonPrimitive(it)) }
        put("properties", properties)
        put("operation", JsonPrimitive(operation))
        if (changedFields != null) put("changedFields", JsonArray(changedFields.map { JsonPrimitive(it) }))
        put("sources", inputs.sources)
        inputs.timeZone?.let { put("timeZone", JsonPrimitive(it)) }
      },
    ) as? JsonObject ?: return none
    val failures = (result["failures"] as? JsonArray).orEmpty().mapNotNull { it as? JsonObject }
    fun messages(severity: String) =
      failures.filter { (it["severity"] as? JsonPrimitive)?.contentOrNull == severity }
        .mapNotNull { (it["message"] as? JsonPrimitive)?.contentOrNull }
    return DeviceRulesResult(result["properties"] as? JsonObject ?: properties, messages("block"), messages("warn"))
  }

  companion object {
    /**
     * The layer's parent link column when it is a related child, which a rule may read though it is not a declared
     * field. The engine counts it as a string field, so the app passes it and adds nothing to the fields itself.
     */
    suspend fun parentKeyOf(db: FieldDatabase, collectionId: String, layer: LayerEntity): String? =
      RelatedLinks.parentLinkOf(RelatedLinks.load(db, collectionId), layer.dataLayerId, layer.layerKey)?.fkColumn
  }
}

/** The one call both save screens make. */
object DeviceRuleRunnerHelper {
  /**
   * Runs the layer's calculation and check rules for [operation] (`create` or `update`). Null when the device could
   * not run them (an engine error, an old engine): the record goes on as it is and the portal decides, so a bug here
   * never blocks a save.
   */
  suspend fun run(
    db: FieldDatabase,
    portal: PortalClient?,
    engine: FieldEngine,
    collectionId: String,
    layer: LayerEntity,
    properties: JsonObject,
    operation: String,
    changedFields: Collection<String>? = null,
  ): DeviceRulesResult? = try {
    val sources = DeviceRuleSources(portal?.let { PortalRuleListApi(it) }, FormRuleListStore(db))
    DeviceRuleRunner(db, engine, sources).apply(collectionId, layer, properties, operation, changedFields)
  } catch (e: kotlin.coroutines.cancellation.CancellationException) {
    throw e
  } catch (e: Exception) {
    null
  }
}

/**
 * Shows a calculation rule's value in the form of a NEW record as the person picks (a species fills its common name),
 * so the person sees it before saving. Port of `liveFill` (device-rules.ts). It keeps what it last wrote into each
 * target: a target that still holds that value counts as blank and is recalculated when the inputs change, while a
 * value the person typed is kept. Checks are not run here; the save runs them.
 */
class LiveFill internal constructor(
  private val targets: Set<String>,
  /** Runs the rules on a record as a new one and answers its properties (null when it could not). */
  private val run: suspend (JsonObject) -> JsonObject?,
) {
  private val written = HashMap<String, JsonElement>()

  /** The target values to change in [record], by field (null clears one). Empty when nothing changes. */
  suspend fun changes(record: JsonObject): Map<String, JsonElement?> {
    // A value this function wrote counts as blank, so a changed pick refills it.
    val input = JsonObject(record.filterKeys { k -> !(k in targets && written[k] != null && record[k] == written[k]) })
    val next = run(input) ?: return emptyMap()
    val out = LinkedHashMap<String, JsonElement?>()
    for (k in targets) {
      val was = record[k]
      val now = next[k]
      if (now != was) out[k] = now
      if (now != null && now != was) written[k] = now else if (now == null) written.remove(k)
    }
    return out
  }

  companion object {
    /** Null when the layer has no calculation rules, the engine is too old, or the device could not set it up. */
    suspend fun create(db: FieldDatabase, portal: PortalClient?, engine: FieldEngine, collectionId: String, layer: LayerEntity): LiveFill? = try {
      if (engine.info.engineVersion < RuleLists.MIN_ENGINE_VERSION) {
        null
      } else {
        val rules = LayerRules.deviceRules(LayerRules.load(db, collectionId)[LayerRules.layerKey(layer.dataLayerId, layer.layerKey)])
          .filter { (it["kind"] as? JsonPrimitive)?.contentOrNull == "calculate" && (it["field"] as? JsonPrimitive)?.contentOrNull != null }
        if (rules.isEmpty()) {
          null
        } else {
          val inputs = DeviceRuleSources(portal?.let { PortalRuleListApi(it) }, FormRuleListStore(db)).load(layer.dataLayerId, layer.layerKey)
          val sources = inputs.sources
          val fields = Json.parseToJsonElement(layer.fieldsJson)
          val parentKey = DeviceRuleRunner.parentKeyOf(db, collectionId, layer)
          if (sources.isEmpty()) {
            null
          } else {
            LiveFill(rules.mapNotNull { (it["field"] as? JsonPrimitive)?.contentOrNull }.toSet()) { input ->
              engine.callOrThrow(
                "rules.apply",
                buildJsonObject {
                  put("rules", JsonArray(rules))
                  put("fields", fields)
                  parentKey?.let { put("parentKeyColumn", JsonPrimitive(it)) }
                  put("properties", input)
                  put("operation", JsonPrimitive("create"))
                  put("sources", sources)
                  inputs.timeZone?.let { put("timeZone", JsonPrimitive(it)) }
                },
              ).let { (it as? JsonObject)?.get("properties") as? JsonObject }
            }
          }
        }
      }
    } catch (e: kotlin.coroutines.cancellation.CancellationException) {
      throw e
    } catch (e: Exception) {
      null
    }
  }
}
