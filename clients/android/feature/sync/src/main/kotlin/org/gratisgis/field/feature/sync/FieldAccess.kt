// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.LayerEntity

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

/**
 * Whether Edit is offered. A record still on this phone was added by this person, so adding is what keeps it editable
 * (an add-only share must not lock them out of their own unsent record); one already on the server needs edit rights.
 * [access] is null when the portal did not say, so the layer's Add setting rules.
 */
fun LayerFieldAccess?.mayEdit(queued: Boolean, addable: Boolean): Boolean =
  if (queued) this?.canAdd ?: addable else this?.canEdit ?: addable

/** Delete follows Edit, and for a record on the server also needs the portal's delete right. */
fun LayerFieldAccess?.mayDelete(queued: Boolean, addable: Boolean): Boolean =
  mayEdit(queued, addable) && (queued || this?.canDelete ?: true)

@Serializable
data class CollectionFieldAccess(
  val layers: List<LayerFieldAccess> = emptyList(),
  /**
   * The collection sets an own-edit window ("no edits once submitted" or a period). The portal only names it when
   * one is set. Kept as a flag: any window can refuse an edit of the person's own record.
   */
  val hasOwnEditWindow: Boolean = false,
  /**
   * The portal adds photos to a record this person created whatever the collection allows (add-only, own-edit
   * window): `PATCH .../features/{id}/photos`. Portals that predate it do not say so.
   */
  val photosAfterRecord: Boolean = false,
) {
  fun entry(dataLayerId: String, layerKey: String): LayerFieldAccess? =
    layers.firstOrNull { it.dataLayerId == dataLayerId && it.layerKey == layerKey }

  /**
   * [layers] as this person sees them: Add is off wherever the portal said this account may not add. The layer's own
   * setting (from the download) is never changed, so another person on the phone keeps Add, and Add is back as soon as a
   * later answer allows it. A layer the answer does not name keeps its own setting.
   */
  fun lowerAdd(layers: List<LayerEntity>): List<LayerEntity> =
    layers.map { layer ->
      val entry = entry(layer.dataLayerId, layer.layerKey)
      if (entry != null && !entry.canAdd && layer.addable) layer.copy(addable = false) else layer
    }

  fun encode(): String = json.encodeToString(serializer(), this)

  companion object {
    /** [layers] with this person's Add right laid over (see [lowerAdd]); unchanged when no access is kept for them. */
    suspend fun lowerAdd(db: FieldDatabase, collectionId: String, scope: AccountScope?, layers: List<LayerEntity>): List<LayerEntity> =
      if (layers.isEmpty()) layers else load(db, collectionId, scope)?.lowerAdd(layers) ?: layers

    /**
     * The `form` table key an entry kept before access was stored per person is under (the same key iOS used). Such an
     * entry was written by whoever downloaded the collection last, so it is read only for that person.
     */
    fun key(collectionId: String): String = "field-access:$collectionId"

    /** The key one person's access to a collection is kept under on one portal (the same key iOS uses). */
    fun keyFor(collectionId: String, scope: AccountScope): String = "field-access:${scope.userId}:${scope.portal}:$collectionId"

    private val json = Json { ignoreUnknownKeys = true }

    fun decode(text: String?): CollectionFieldAccess? =
      text?.let {
        runCatching {
          val decoded = json.decodeFromString(serializer(), it)
          val named = (json.parseToJsonElement(it) as? kotlinx.serialization.json.JsonObject)?.containsKey("ownEditWindow") == true
          if (named) decoded.copy(hasOwnEditWindow = true) else decoded
        }.getOrNull()
      }

    /**
     * The access [scope] was given for [collectionId] by its last download; null when none was stored for this person
     * (or nobody is signed in), so what another person on the phone was allowed is never applied to this one.
     */
    suspend fun load(db: FieldDatabase, collectionId: String, scope: AccountScope?): CollectionFieldAccess? {
      if (scope == null) return null
      decode(db.forms().get(keyFor(collectionId, scope))?.schemaJson)?.let { return it }
      // An entry from before access was kept per person is this person's only when they downloaded the collection.
      val row = db.collections().get(collectionId) ?: return null
      return if (scope.ownsCollection(row)) decode(db.forms().get(key(collectionId))?.schemaJson) else null
    }
  }
}
