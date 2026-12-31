// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * The form a collection binds to one layer. The same rule as `boundFormFor` in
 * `packages/shared-types/src/data-collection.ts`, which the web field app and the portal use; keep the two in step.
 *
 * A layer's own entry in `layerForms` (keyed `<data layer item id>|<layer key>`) wins. Its `formItemId` is a form id,
 * or null for "no custom form", and null does not fall back. A layer with no entry uses `formBindings[<layer key>]`,
 * the older binding that every layer with that key shares. An empty or non-text id counts as none.
 */
object LayerFormBinding {
  fun boundFormItemId(data: JsonObject?, dataLayerId: String, layerKey: String): String? {
    val own = (data?.get("layerForms") as? JsonObject)?.get("$dataLayerId|$layerKey")
    if (own is JsonObject) return idOf(own["formItemId"])
    val byKey = (data?.get("formBindings") as? JsonObject)?.get(layerKey)
    return if (byKey is JsonObject) idOf(byKey["formItemId"]) else null
  }

  private fun idOf(value: Any?): String? =
    (value as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotEmpty() }
}
