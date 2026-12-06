// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.core.database.LayerEntity

/** How a collection opens: on its map, or on its form list and start screen. */
enum class CollectionEntry { Map, Form }

/**
 * Decides whether a collection opens map-first or form-first. This is the same rule as
 * `resolveCollectionEntry` in `packages/shared-types/src/data-collection.ts`, which the web field app
 * uses; keep the two in step.
 *
 * An explicit `entry` of `map` or `form` wins (`map` on a collection with no map is form-first). With
 * `auto` or nothing, a collection with no map is form-first; one with a map is map-first when any
 * addable layer has geometry, or when nothing is addable (the map is all there is to show), and
 * form-first otherwise.
 */
object CollectionEntryRules {
  fun resolve(data: JsonObject?, layers: List<LayerEntity>): CollectionEntry {
    val entry = (data?.get("entry") as? JsonPrimitive)?.takeIf { it.isString }?.content
    val hasMap = (data?.get("mapId") as? JsonPrimitive)?.let { it.isString && it.content.isNotEmpty() } == true
    if (entry == "map") return if (hasMap) CollectionEntry.Map else CollectionEntry.Form
    if (entry == "form") return CollectionEntry.Form
    if (!hasMap) return CollectionEntry.Form
    val spatial = layers.any { it.addable && it.geometryType != null }
    val anyAddable = layers.any { it.addable }
    return if (spatial || !anyAddable) CollectionEntry.Map else CollectionEntry.Form
  }

  /** The layers the start screen offers a new record on: addable tables. A spatial layer needs a place and is added on the map. */
  fun formTargets(layers: List<LayerEntity>): List<LayerEntity> = layers.filter { it.addable && it.geometryType == null }
}
