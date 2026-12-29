// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import kotlinx.serialization.Serializable
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.Json

/**
 * A layer's access check that has not finished. When the server's access fingerprint is not the one a layer was read
 * under, the change-only updates carry on as usual and the layer is read whole once more: the rows that read does not
 * return have left the person's reach and are removed, but only when the read is complete. This keeps where that read
 * got to, so a cut-off connection resumes from the next page instead of starting again, and the fingerprint the server
 * gave BEFORE the read began (stored when it completes, never one taken after it).
 *
 * Kept in the forms table so no schema changes.
 */
@Serializable
data class AccessCheck(
  /** The server's fingerprint before the read started; null when the server sends none. */
  val fingerprint: String?,
  /** The stamp the read writes on its rows; the rows it did not rewrite are the ones that go. */
  val stamp: String,
  /** The next page of the read, and the snapshot time it is pinned to. Null before the first page. */
  val cursor: String? = null,
  val at: String? = null,
  /**
   * The layer's change cursor as of when the read started. The read shows the layer as of then, so when it completes the
   * layer's cursor goes back to here and the next sync replays whatever changed since (a delete, an edit), however long
   * the read took across syncs.
   */
  val version: Long? = null,
) {
  companion object {
    private const val PREFIX = "accesscheck:"
    private val json = Json { ignoreUnknownKeys = true }

    fun key(collectionId: String, dataLayerId: String, layerKey: String): String = "$PREFIX$collectionId:$dataLayerId:$layerKey"
    fun prefix(collectionId: String): String = "$PREFIX$collectionId:"

    suspend fun load(db: FieldDatabase, collectionId: String, dataLayerId: String, layerKey: String): AccessCheck? =
      db.forms().get(key(collectionId, dataLayerId, layerKey))?.schemaJson?.let { runCatching { json.decodeFromString<AccessCheck>(it) }.getOrNull() }

    suspend fun save(db: FieldDatabase, collectionId: String, dataLayerId: String, layerKey: String, check: AccessCheck, now: String) {
      db.forms().upsert(FormEntity(id = key(collectionId, dataLayerId, layerKey), schemaJson = json.encodeToString(check), requiredEngineVersion = null, cachedAt = now))
    }

    suspend fun clear(db: FieldDatabase, collectionId: String, dataLayerId: String, layerKey: String) {
      db.forms().delete(key(collectionId, dataLayerId, layerKey))
    }
  }
}
