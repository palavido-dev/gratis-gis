// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.core.database.LayerEntity
import org.junit.Test
import org.junit.Assert.assertEquals

class CollectionEntryTest {
  private fun data(s: String) = Json.parseToJsonElement(s).jsonObject

  private fun layer(key: String, geometry: String?, addable: Boolean = true) = LayerEntity(
    collectionId = "c", dataLayerId = "d", layerKey = key, label = key, geometryType = geometry, fieldsJson = "[]",
    schemaHash = "h", editingPolicy = "all-rows", addable = addable, boundFormItemId = null,
  )

  @Test
  fun noMapIsFormFirstWhateverTheEntry() {
    assertEquals(CollectionEntry.Form, CollectionEntryRules.resolve(data("""{"targets":[]}"""), emptyList()))
    assertEquals(CollectionEntry.Form, CollectionEntryRules.resolve(data("""{"entry":"map"}"""), emptyList()))
  }

  @Test
  fun explicitEntryWins() {
    val layers = listOf(layer("p", "Point"))
    assertEquals(CollectionEntry.Form, CollectionEntryRules.resolve(data("""{"mapId":"m","entry":"form"}"""), layers))
    assertEquals(CollectionEntry.Map, CollectionEntryRules.resolve(data("""{"mapId":"m","entry":"map"}"""), listOf(layer("t", null))))
  }

  @Test
  fun autoOpensTheMapWhenAnAddableLayerHasGeometry() {
    val d = data("""{"mapId":"m"}""")
    assertEquals(CollectionEntry.Map, CollectionEntryRules.resolve(d, listOf(layer("p", "Point"), layer("t", null))))
  }

  @Test
  fun autoOpensTheFormsWhenOnlyTablesAreAddable() {
    val d = data("""{"mapId":"m","entry":"auto"}""")
    assertEquals(CollectionEntry.Form, CollectionEntryRules.resolve(d, listOf(layer("t", null), layer("p", "Point", addable = false))))
  }

  @Test
  fun aMapWithNothingAddableStaysMapFirst() {
    assertEquals(CollectionEntry.Map, CollectionEntryRules.resolve(data("""{"mapId":"m"}"""), emptyList()))
    assertEquals(CollectionEntry.Map, CollectionEntryRules.resolve(data("""{"mapId":"m"}"""), listOf(layer("p", "Point", addable = false))))
  }

  @Test
  fun theStartScreenOffersAddableTablesAndPointLayers() {
    val layers = listOf(layer("t1", null), layer("t2", null, addable = false), layer("p", "Point"), layer("p2", "point", addable = false))
    assertEquals(listOf("t1", "p"), CollectionEntryRules.formTargets(layers).map { it.layerKey })
  }

  @Test
  fun aCollectionOfOnlyPointLayersHasStartTargets() {
    assertEquals(listOf("p"), CollectionEntryRules.formTargets(listOf(layer("p", "Point"))).map { it.layerKey })
  }

  @Test
  fun linesAndPolygonsNeedAMapAndAreNotOffered() {
    val layers = listOf(layer("l", "LineString"), layer("g", "Polygon"))
    assertEquals(emptyList<String>(), CollectionEntryRules.formTargets(layers).map { it.layerKey })
  }
}
