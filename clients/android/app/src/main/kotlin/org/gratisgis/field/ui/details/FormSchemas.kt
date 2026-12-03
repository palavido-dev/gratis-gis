// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import android.app.Application
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.core.engine.CallResult
import org.gratisgis.field.feature.forms.R as FormsR

/** A layer's form schema, and whether this build's engine can evaluate it. */
data class LayerForm(val schema: JsonObject, val tooNewMessage: String?)

/**
 * The form a feature of a layer is read and edited with: the layer's
 * bound form, or the one the engine derives from its fields when none is
 * bound, as the web does. The same rule `FormCaptureViewModel` follows
 * for a new feature.
 */
object FormSchemas {
  private val json = Json { ignoreUnknownKeys = true }

  suspend fun forLayer(app: FieldApplication, layer: LayerEntity): LayerForm {
    val formId = layer.boundFormItemId
    val engine = app.engine.await()
    val schema: JsonObject
    val requiredVersion: Int?
    if (formId != null) {
      val form = app.db.forms().get(formId) ?: error("Form $formId not cached. Download the collection offline first.")
      schema = json.parseToJsonElement(form.schemaJson).jsonObject
      requiredVersion = form.requiredEngineVersion
    } else {
      val r = engine.call(
        "form.fromLayer",
        buildJsonObject {
          put(
            "layer",
            buildJsonObject {
              put("key", layer.layerKey)
              put("label", layer.label)
              put("fields", json.parseToJsonElement(layer.fieldsJson))
            },
          )
          put(
            "options",
            buildJsonObject {
              put("dataLayerId", layer.dataLayerId)
              put("formId", layer.layerKey)
            },
          )
        },
      )
      schema = when (r) {
        is CallResult.Ok -> r.result.jsonObject
        is CallResult.Error -> error("${r.code}: ${r.message}")
      }
      requiredVersion = null
    }
    val walked = when (val r = engine.call("form.requirement", buildJsonObject { put("form", schema) })) {
      is CallResult.Ok -> (r.result as? JsonObject)?.get("version")?.jsonPrimitive?.intOrNull
      is CallResult.Error -> null
    } ?: Int.MAX_VALUE
    val needed = maxOf(requiredVersion ?: 0, walked)
    val have = engine.info.engineVersion
    val message = if (needed > have) {
      (app as Application).getString(FormsR.string.form_needs_update, needed, have)
    } else {
      null
    }
    return LayerForm(schema, message)
  }
}
