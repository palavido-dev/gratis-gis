// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull

/**
 * The feature a new related record is added under: its global id, which the record's key column is set to,
 * and its title, for the "For …" banner over the form.
 */
data class RelatedParent(val id: String, val title: String) {
  /** [properties] with the key column of [link] pointing at this parent, in the spelling the server keeps. */
  fun applyTo(properties: JsonObject, link: RelatedLink): JsonObject =
    JsonObject(properties + (link.fkColumn to (JsonPrimitive(RelatedLinks.normalizeKey(id)) as JsonElement)))

  companion object {
    /**
     * Reserved draft key. A draft of a related record keeps its parent inside its saved answers, as
     * SchemaDrift keeps its hash, so a resumed draft is still for the same parent and no column is needed.
     * It is never a question id, and [strip] takes it out before the engine sees the answers.
     */
    const val KEY = "__relatedParent"

    fun read(saved: JsonObject): RelatedParent? {
      val o = saved[KEY] as? JsonObject ?: return null
      val id = (o["id"] as? JsonPrimitive)?.takeIf { it !is JsonNull && it.isString }?.contentOrNull?.takeIf { it.isNotBlank() } ?: return null
      val title = (o["title"] as? JsonPrimitive)?.takeIf { it !is JsonNull && it.isString }?.contentOrNull.orEmpty()
      return RelatedParent(id, title)
    }

    fun strip(saved: JsonObject): JsonObject = if (KEY in saved) JsonObject(saved - KEY) else saved

    fun stamp(response: JsonObject, parent: RelatedParent?): JsonObject =
      if (parent == null) response
      else JsonObject(
        response + (KEY to (buildJsonObject { put("id", JsonPrimitive(parent.id)); put("title", JsonPrimitive(parent.title)) } as JsonElement)),
      )
  }
}
