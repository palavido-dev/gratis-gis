// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.FormEntity
import java.time.Instant

/**
 * An edit that was not saved, kept on the phone so it is still there after the app closes. One per record and person,
 * in the form table under its own key. It holds the record as the edit began (its properties and observation id), so
 * a resumed edit is judged against that version: if the record changed meanwhile, the normal conflict check says so.
 */
object EditDrafts {
  /** What was kept: the edit as text, and the version of the record it began on. */
  data class Draft(val edit: String, val base: String?, val properties: JsonObject)

  private const val PREFIX = "editdraft/"
  private val json = Json { ignoreUnknownKeys = true }

  @OptIn(ExperimentalCoroutinesApi::class)
  private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO.limitedParallelism(1))

  fun key(account: AccountScope, ref: FeatureRef): String =
    "$PREFIX${account.portal}/${account.userId}/${ref.collectionId}/${ref.dataLayerId}/${ref.layerKey}/${ref.globalId}"

  /** Write [draft], or remove the row when it is null. Writes go one after another, so the last one wins. */
  fun keep(db: FieldDatabase, key: String, draft: Draft?) {
    scope.launch {
      runCatching {
        if (draft == null) {
          db.forms().delete(key)
        } else {
          val text = buildJsonObject {
            put("edit", JsonPrimitive(draft.edit))
            put("base", draft.base?.let { JsonPrimitive(it) } ?: kotlinx.serialization.json.JsonNull)
            put("properties", draft.properties)
          }.toString()
          db.forms().upsert(FormEntity(id = key, schemaJson = text, requiredEngineVersion = null, cachedAt = Instant.now().toString()))
        }
      }
    }
  }

  suspend fun find(db: FieldDatabase, key: String): Draft? {
    val row = db.forms().get(key) ?: return null
    val o = runCatching { json.parseToJsonElement(row.schemaJson) as? JsonObject }.getOrNull() ?: return null
    val edit = (o["edit"] as? JsonPrimitive)?.contentOrNull ?: return null
    val props = o["properties"] as? JsonObject ?: return null
    return Draft(edit, (o["base"] as? JsonPrimitive)?.contentOrNull, props)
  }
}
