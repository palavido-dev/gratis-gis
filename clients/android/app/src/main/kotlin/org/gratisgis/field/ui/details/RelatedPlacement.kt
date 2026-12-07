// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.core.location.GpsBanners
import org.gratisgis.field.feature.capture.VertexEdit
import org.gratisgis.field.feature.sync.RelatedLink
import org.gratisgis.field.ui.capture.PendingPlacement
import java.util.UUID

/** Where a new related point starts, the same rule as the web field app: the GPS fix, else the parent's own spot. */
object RelatedPlacement {
  fun point(app: FieldApplication, parent: FeatureRef, link: RelatedLink, parentGeometry: JsonObject?, parentTitle: String): PendingPlacement? {
    val state = app.locationSource.state.value
    // An approximate (coarse) or old fix is never used to place a record.
    val fix = state.fix?.takeIf { !state.approximateOnly && !GpsBanners.isStale(it, app.locationSource.nowElapsedMs()) }
    val (lon, lat) = if (fix != null) {
      fix.lon to fix.lat
    } else {
      val first = VertexEdit.of(parentGeometry)?.vertices?.firstOrNull() ?: return null
      first.lon to first.lat
    }
    return PendingPlacement(
      id = UUID.randomUUID().toString(),
      collectionId = parent.collectionId,
      dataLayerId = link.dataLayerId,
      layerKey = link.childLayerKey,
      geometry = JsonObject(mapOf("type" to JsonPrimitive("Point"), "coordinates" to JsonArray(listOf(JsonPrimitive(lon), JsonPrimitive(lat))))),
      fix = fix,
      parentId = parent.globalId,
      parentTitle = parentTitle,
    )
  }
}
