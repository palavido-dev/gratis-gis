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
  fun resolve(data: JsonObject?, all: List<LayerEntity>, links: List<RelatedLink> = emptyList()): CollectionEntry {
    // A related table is added from its parent's details, so it never makes a collection form-first.
    val layers = RelatedLinks.withoutChildren(all, links)
    val entry = (data?.get("entry") as? JsonPrimitive)?.takeIf { it.isString }?.content
    val hasMap = (data?.get("mapId") as? JsonPrimitive)?.let { it.isString && it.content.isNotEmpty() } == true
    if (entry == "map") return if (hasMap) CollectionEntry.Map else CollectionEntry.Form
    if (entry == "form") return CollectionEntry.Form
    if (!hasMap) return CollectionEntry.Form
    val spatial = layers.any { it.addable && it.geometryType != null }
    val anyAddable = layers.any { it.addable }
    return if (spatial || !anyAddable) CollectionEntry.Map else CollectionEntry.Form
  }

  /**
   * The layers the start screen offers a new record on: addable tables, and addable point layers. A point layer is
   * placed by the form's own location question (as Survey123 does), so a form-first collection can collect into one
   * with no map. A line or polygon layer needs a shape drawn on a map and is not offered here. A related table is
   * added from its parent's details.
   */
  fun formTargets(layers: List<LayerEntity>, links: List<RelatedLink> = emptyList()): List<LayerEntity> =
    RelatedLinks.withoutChildren(layers, links).filter { it.addable && (it.geometryType == null || isPoint(it.geometryType)) }

  private fun isPoint(geometryType: String?): Boolean = geometryType?.lowercase() in setOf("point", "multipoint")
}
