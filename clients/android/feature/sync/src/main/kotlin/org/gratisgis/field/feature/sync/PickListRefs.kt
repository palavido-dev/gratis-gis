// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * Which pick lists a collection's forms need on the device. A layer's
 * field points at one with `domain: { type: "coded-value-ref",
 * pickListItemId }` (the form generated from a layer takes it from
 * there), and a hand-built form's select question carries `pickListId`.
 * The web downloader walks the same two places (`field-runtime.tsx`).
 */
object PickListRefs {

  /** The `form` table key a downloaded pick list is kept under. */
  const val KEY_PREFIX = "picklist:"

  fun key(pickListId: String): String = KEY_PREFIX + pickListId

  /** Pick lists named by the layer's fields (the cached `fieldsJson` array). */
  fun fromFields(fieldsJson: String): Set<String> {
    val fields = runCatching { Json.parseToJsonElement(fieldsJson) }.getOrNull() as? JsonArray ?: return emptySet()
    return fields.mapNotNull { f ->
      val domain = (f as? JsonObject)?.get("domain") as? JsonObject ?: return@mapNotNull null
      if (text(domain["type"]) != "coded-value-ref") return@mapNotNull null
      text(domain["pickListItemId"])
    }.toSet()
  }

  /** Pick lists named by a form's questions, groups included. */
  fun fromQuestions(questions: JsonElement?): Set<String> {
    val out = linkedSetOf<String>()
    fun walk(el: JsonElement?) {
      for (q in (el as? JsonArray).orEmpty()) {
        val o = q as? JsonObject ?: continue
        text(o["pickListId"])?.let { out += it }
        walk(o["children"])
      }
    }
    walk(questions)
    return out
  }

  private fun text(el: JsonElement?): String? = (el as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
}
