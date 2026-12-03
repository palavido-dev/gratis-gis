// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * Puts a pick list's entries into the questions that name it, as the
 * web field runtime does before it draws a form (`resolvePickListChoices`):
 * a designer leaves `choices` empty and writes `pickListId`, and the
 * runtime fills the choices in. The engine validates a choice against
 * `choices`, so the schema it sees must carry them too.
 *
 * Choices the author wrote by hand win over the list, as on the web.
 */
object PickListResolver {

  /** Every pick list a form refers to by id and has no inline choices for. */
  fun referencedIds(schema: JsonObject): Set<String> {
    val out = linkedSetOf<String>()
    walk(schema["questions"]) { q ->
      val id = (q["pickListId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
      if (id != null && !hasChoices(q)) out += id
    }
    return out
  }

  /** The schema with each referenced list's entries as that question's choices. */
  fun resolve(schema: JsonObject, lists: Map<String, List<FormChoice>>): JsonObject {
    if (lists.isEmpty()) return schema
    val questions = schema["questions"] as? JsonArray ?: return schema
    return JsonObject(schema + ("questions" to JsonArray(questions.map { fill(it, lists) })))
  }

  /** The entries of a cached `PickListData` as choices. */
  fun choicesOf(data: JsonObject): List<FormChoice> =
    (data["entries"] as? JsonArray).orEmpty().mapNotNull { e ->
      val o = e as? JsonObject ?: return@mapNotNull null
      val code = (o["code"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: return@mapNotNull null
      val label = (o["label"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: code
      FormChoice(code, label)
    }

  private fun hasChoices(q: JsonObject): Boolean = (q["choices"] as? JsonArray)?.isNotEmpty() == true

  private fun fill(el: JsonElement, lists: Map<String, List<FormChoice>>): JsonElement {
    val q = el as? JsonObject ?: return el
    var out: JsonObject = q
    val children = q["children"] as? JsonArray
    if (children != null) out = JsonObject(out + ("children" to JsonArray(children.map { fill(it, lists) })))
    val id = (q["pickListId"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
    val list = id?.let { lists[it] }
    if (list != null && !hasChoices(q)) {
      out = JsonObject(
        out + ("choices" to JsonArray(list.map { c -> buildJsonObject { put("value", c.value); put("label", c.label) } })),
      )
    }
    return out
  }

  private fun walk(el: JsonElement?, visit: (JsonObject) -> Unit) {
    val arr = el as? JsonArray ?: return
    for (e in arr) {
      val q = e as? JsonObject ?: continue
      visit(q)
      walk(q["children"], visit)
    }
  }
}
