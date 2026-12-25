// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.feature.forms.model.PickListResolver
import org.gratisgis.field.feature.sync.PickListRefs
import java.time.Instant

/**
 * The pick lists a form's choice questions read, for a new record and for an edit alike: put their choices in, asking the
 * portal for a list the phone does not hold (all at once, one cap, not at all when offline).
 */
object PickListSchemas {
  private val json = Json { ignoreUnknownKeys = true }

  suspend fun heal(app: FieldApplication, ids: Set<String>): Int = PickListRefs.healMissing(
    ids,
    have = { app.db.forms().get(PickListRefs.key(it)) != null },
    fetch = { id -> app.portal?.getItem(id)?.let { PickListRefs.Fetched(it.type, it.data) } },
    store = { id, data ->
      app.db.forms().upsert(FormEntity(id = PickListRefs.key(id), schemaJson = data.toString(), requiredEngineVersion = null, cachedAt = Instant.now().toString()))
    },
    online = { app.connectivity.online.value },
  )

  /** True when the phone now holds every one of [ids]. */
  suspend fun allHeld(app: FieldApplication, ids: Set<String>): Boolean = ids.all { app.db.forms().get(PickListRefs.key(it)) != null }

  /** The choices of each of [ids] the phone holds. */
  suspend fun choicesOf(app: FieldApplication, ids: Set<String>): Map<String, List<org.gratisgis.field.feature.forms.model.FormChoice>> =
    ids.mapNotNull { id ->
      val row = app.db.forms().get(PickListRefs.key(id)) ?: return@mapNotNull null
      val data = runCatching { json.parseToJsonElement(row.schemaJson).jsonObject }.getOrNull() ?: return@mapNotNull null
      id to PickListResolver.choicesOf(data)
    }.toMap()

  /** [schema] with each referenced list's entries as that question's choices. */
  suspend fun resolve(app: FieldApplication, schema: JsonObject): JsonObject {
    val ids = PickListResolver.referencedIds(schema)
    if (ids.isEmpty()) return schema
    heal(app, ids)
    val lists = ids.mapNotNull { id ->
      val row = app.db.forms().get(PickListRefs.key(id)) ?: return@mapNotNull null
      val data = runCatching { json.parseToJsonElement(row.schemaJson).jsonObject }.getOrNull() ?: return@mapNotNull null
      id to PickListResolver.choicesOf(data)
    }.toMap()
    return PickListResolver.resolve(schema, lists)
  }
}
