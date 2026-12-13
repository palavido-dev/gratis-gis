// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import org.gratisgis.field.core.database.FieldDatabase

/**
 * What this account may do on one layer through a collection (`GET /api/items/{id}/field-access`): the portal works it
 * out from the layer's sharing and the collection's, by the same rules its write routes use.
 */
@Serializable
data class LayerFieldAccess(
  val dataLayerId: String,
  val layerKey: String,
  val canAdd: Boolean = false,
  val canEdit: Boolean = false,
  val canDelete: Boolean = false,
  /** Whose records Edit and Delete reach: "all" or only the caller's "own". */
  val editRows: String = "own",
) {
  val ownRowsOnly: Boolean get() = editRows != "all"
}

@Serializable
data class CollectionFieldAccess(val layers: List<LayerFieldAccess> = emptyList()) {
  fun entry(dataLayerId: String, layerKey: String): LayerFieldAccess? =
    layers.firstOrNull { it.dataLayerId == dataLayerId && it.layerKey == layerKey }

  fun encode(): String = json.encodeToString(serializer(), this)

  companion object {
    /** The `form` table key a collection's access is kept under (the same key iOS uses). */
    fun key(collectionId: String): String = "field-access:$collectionId"

    private val json = Json { ignoreUnknownKeys = true }

    fun decode(text: String?): CollectionFieldAccess? =
      text?.let { runCatching { json.decodeFromString(serializer(), it) }.getOrNull() }

    /** The access stored for [collectionId] by the last download; null when none was ever stored. */
    suspend fun load(db: FieldDatabase, collectionId: String): CollectionFieldAccess? =
      decode(db.forms().get(key(collectionId))?.schemaJson)
  }
}
