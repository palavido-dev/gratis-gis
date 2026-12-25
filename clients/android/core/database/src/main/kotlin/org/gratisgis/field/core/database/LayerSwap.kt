// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import androidx.room.withTransaction

/**
 * Swaps a collection's layers for the new set and saves the rows that go with them (related-table links, layer
 * rules) in one transaction: either all of it is written or none, so an update that stops part way leaves the old
 * set whole instead of new links beside old layers.
 */
suspend fun FieldDatabase.replaceLayers(collectionId: String, layers: List<LayerEntity>, alongside: List<FormEntity>) {
  withTransaction {
    layers().deleteForCollection(collectionId)
    layers().upsertAll(layers)
    alongside.forEach { forms().upsert(it) }
  }
}
