// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.recent

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.feature.sync.RelatedRows
import org.gratisgis.field.ui.details.FeatureLoader
import org.gratisgis.field.ui.details.FeatureRef

/**
 * A name for each record in the Recent and Submissions lists, from the record's own answers (the details
 * sheet's title rule: a name/title field, else the first text answer, never a raw date or id). Read from this
 * phone only, never from the portal, so a list stays quick offline. Mirrors iOS.
 */
object RecentTitles {
  suspend fun fill(app: FieldApplication, collectionId: String?, rows: List<RecentRow>): List<RecentRow> {
    if (collectionId == null || rows.isEmpty()) return rows
    val loader = FeatureLoader(app)
    return withContext(Dispatchers.IO) {
      rows.map { r ->
        if (r.op == "delete") r
        else {
          val loaded = runCatching { loader.load(FeatureRef(collectionId, r.dataLayerId, r.layerKey, r.globalId), allowLive = false) }.getOrNull()
          r.copy(title = loaded?.let { RelatedRows.title(it.properties, it.layer.fieldsJson) })
        }
      }
    }
  }

  /** The same name from a draft's saved answers (a JSON object), null when none reads as a name. */
  fun ofResponse(responseJson: String, fieldsJson: String? = null): String? =
    (runCatching { Json.parseToJsonElement(responseJson) }.getOrNull() as? JsonObject)?.let { RelatedRows.title(it, fieldsJson) }
}
