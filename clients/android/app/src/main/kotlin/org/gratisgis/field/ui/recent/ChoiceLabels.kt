// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.recent

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.feature.forms.model.PickListResolver
import org.gratisgis.field.feature.map.LayerRenderer
import org.gratisgis.field.feature.map.MapLayerSpec
import org.gratisgis.field.feature.sync.PickListRefs

/**
 * The form's own words for a class value ("Downed tree" for the stored `downed_tree`), so a classified layer's rows
 * read like the form does. Read from the forms saved on the phone. A layer with no bound form, or a field that is
 * not a choice question, has none, and the row falls back to the value tidied.
 */
object ChoiceLabels {
  private val json = Json { ignoreUnknownKeys = true }

  /** The `value` to `label` choices of the question [field] in a (pick-list-resolved) form [schema]; empty when it has none. */
  fun labelsOf(schema: JsonObject, field: String): Map<String, String> {
    fun find(el: kotlinx.serialization.json.JsonElement?): Map<String, String>? {
      for (e in (el as? JsonArray).orEmpty()) {
        val q = e as? JsonObject ?: continue
        // A question writes to its `bindTo.column` when it has one, else to its id.
        val column = ((q["bindTo"] as? JsonObject)?.get("column") as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull
          ?: (q["id"] as? JsonPrimitive)?.contentOrNull
        if (column == field) {
          val out = LinkedHashMap<String, String>()
          for (c in (q["choices"] as? JsonArray).orEmpty()) {
            val o = c as? JsonObject ?: continue
            val v = (o["value"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: continue
            out[v] = (o["label"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull ?: v
          }
          return out
        }
        // A repeat group's children write to another layer's table, not to this one.
        val repeats = q["repeat"].let { it != null && it !is JsonNull && !(it is JsonPrimitive && it.contentOrNull == "false") }
        if (!repeats) find(q["children"])?.let { return it }
      }
      return null
    }
    return find(schema["questions"]).orEmpty()
  }

  /** For each layer drawn by unique values and bound to a saved form: its class field's labels, keyed `dataLayerId/layerKey`. */
  suspend fun forLayers(app: FieldApplication, collectionId: String, specs: Map<String, MapLayerSpec>): Map<String, Map<String, String>> =
    withContext(Dispatchers.IO) {
      val out = HashMap<String, Map<String, String>>()
      for ((id, spec) in specs) {
        val field = (spec.paint.renderer as? LayerRenderer.UniqueValues)?.field ?: continue
        val layer = app.db.layers().get(collectionId, spec.dataLayerId, spec.layerKey) ?: continue
        val formId = layer.boundFormItemId ?: continue
        val schema = runCatching { json.parseToJsonElement(app.db.forms().get(formId)?.schemaJson ?: return@runCatching null).jsonObject }.getOrNull() ?: continue
        val lists = PickListResolver.referencedIds(schema).mapNotNull { pid ->
          val row = app.db.forms().get(PickListRefs.key(pid)) ?: return@mapNotNull null
          val data = runCatching { json.parseToJsonElement(row.schemaJson).jsonObject }.getOrNull() ?: return@mapNotNull null
          pid to PickListResolver.choicesOf(data)
        }.toMap()
        val labels = labelsOf(PickListResolver.resolve(schema, lists), field)
        if (labels.isNotEmpty()) out[id] = labels
      }
      out
    }
}
