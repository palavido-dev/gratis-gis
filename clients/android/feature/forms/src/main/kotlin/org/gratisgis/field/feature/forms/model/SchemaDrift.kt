// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * The form change warning (screen `1g`). A record started on one version
 * of a layer's schema can be finished after a download brought another.
 * The server has no form version number, so the stand-in is the layer's
 * `schemaHash` (the engine's `feature.schemaCanonical`, hashed), which
 * a draft keeps from the moment it was started.
 *
 * The hash rides inside the draft's saved response under a reserved key,
 * so no database column is needed; [strip] takes it out before the
 * engine ever sees the response.
 */
object SchemaDrift {

  /** Reserved response key. It is never a question id, and the engine never sees it. */
  const val KEY = "__capturedSchemaHash"

  /** The hash a saved response was captured against, or null for a draft saved before this existed. */
  fun capturedHash(saved: JsonObject): String? = (saved[KEY] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull

  /** The response without the reserved key. */
  fun strip(saved: JsonObject): JsonObject = if (KEY in saved) JsonObject(saved - KEY) else saved

  /** The response with [hash] recorded, for saving. */
  fun stamp(response: JsonObject, hash: String?): JsonObject =
    if (hash == null) response else JsonObject(response + (KEY to (JsonPrimitive(hash) as JsonElement)))

  /**
   * True when the record was captured against another schema than the
   * layer has now. Unknown on either side is not drift: a draft with no
   * recorded hash, or a layer with none, cannot be compared.
   */
  fun drifted(captured: String?, current: String?): Boolean =
    captured != null && current != null && captured != current
}
