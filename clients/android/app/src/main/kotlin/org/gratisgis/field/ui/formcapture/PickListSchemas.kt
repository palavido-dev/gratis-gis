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

  /** Whether the move from the shared keys has succeeded; a read waits for it for at most [waitMs], then counts it as not done. */
  suspend fun moved(app: FieldApplication, waitMs: Long = 5_000): Boolean =
    kotlinx.coroutines.withTimeoutOrNull(waitMs) { app.pickListsMigrated.await() } ?: false

  suspend fun heal(app: FieldApplication, ids: Set<String>): Int {
    val scope = app.accountScope() ?: return 0
    val migrated = moved(app)
    return PickListRefs.healMissing(
      ids,
      have = { PickListRefs.read(app.db, scope, it, migrated) != null },
      fetch = { id -> app.portal?.getItem(id)?.let { PickListRefs.Fetched(it.type, it.data) } },
      store = { id, data ->
        app.db.forms().upsert(FormEntity(id = PickListRefs.key(scope, id), schemaJson = data.toString(), requiredEngineVersion = null, cachedAt = Instant.now().toString()))
      },
      online = { app.connectivity.online.value },
    )
  }

  /** True when the phone now holds every one of [ids]. */
  suspend fun allHeld(app: FieldApplication, ids: Set<String>): Boolean {
    val scope = app.accountScope() ?: return false
    val migrated = moved(app)
    return ids.all { PickListRefs.read(app.db, scope, it, migrated) != null }
  }

  /** The choices of each of [ids] the phone holds. */
  suspend fun choicesOf(app: FieldApplication, ids: Set<String>): Map<String, List<org.gratisgis.field.feature.forms.model.FormChoice>> {
    val scope = app.accountScope() ?: return emptyMap()
    val migrated = moved(app)
    return ids.mapNotNull { id ->
      val row = PickListRefs.read(app.db, scope, id, migrated) ?: return@mapNotNull null
      val data = runCatching { json.parseToJsonElement(row.schemaJson).jsonObject }.getOrNull() ?: return@mapNotNull null
      id to PickListResolver.choicesOf(data)
    }.toMap()
  }

  /** [schema] with each referenced list's entries as that question's choices. */
  suspend fun resolve(app: FieldApplication, schema: JsonObject): JsonObject {
    val ids = PickListResolver.referencedIds(schema)
    if (ids.isEmpty()) return schema
    heal(app, ids)
    val lists = choicesOf(app, ids)
    return PickListResolver.resolve(schema, lists)
  }
}
