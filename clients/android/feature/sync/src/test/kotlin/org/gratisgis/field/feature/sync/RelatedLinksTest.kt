// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.core.database.LayerEntity
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class RelatedLinksTest {
  private fun layers(s: String): JsonArray = Json.parseToJsonElement(s).jsonArray
  private fun props(s: String) = Json.parseToJsonElement(s).jsonObject

  private val stormwater = layers(
    """[
      {"id":"sites","label":"Sites","geometryType":"Point","fields":[]},
      {"id":"visits","label":"Sampling visits","parentLayerId":"sites","parentFkColumn":"site_gid",
       "recordName":"Sampling visit","onParentDelete":"block","relatedSortField":"visited_at","relatedSummaryField":"sampler"},
      {"id":"notes","label":"Notes","parentLayerId":"sites","parentFkColumn":"site_gid"}
    ]""",
  )

  @Test
  fun theEngineIsToldWhichColumnNamesTheParent() {
    val keys = RelatedLinks.parentKeyLinks(RelatedLinks.fromDataLayer("dl", stormwater))
    assertEquals(2, keys.size)
    val first = keys[0].jsonObject
    assertEquals("dl", first.getValue("dataLayerId").toString().trim('"'))
    assertEquals("visits", first.getValue("childLayerKey").toString().trim('"'))
    assertEquals("site_gid", first.getValue("fkColumn").toString().trim('"'))
    assertTrue(RelatedLinks.parentKeyLinks(emptyList()).isEmpty())
  }

  @Test
  fun aRelatedTableNamesItsParentKeyAndWords() {
    val links = RelatedLinks.fromDataLayer("dl", stormwater)
    assertEquals(listOf("visits", "notes"), links.map { it.childLayerKey })
    val visits = links[0]
    assertEquals("sites", visits.parentLayerKey)
    assertEquals("site_gid", visits.fkColumn)
    assertEquals("Sampling visit", visits.recordName)
    assertEquals("Sampling visits", visits.label)
    assertEquals("block", visits.onParentDelete)
    assertEquals("visited_at", visits.sortField)
    assertEquals("sampler", visits.summaryField)
    assertTrue(visits.isTable)
    // No record name: the table's own label, never a fixed word.
    assertEquals("Notes", links[1].recordName)
    assertEquals("delete", links[1].onParentDelete)
  }

  @Test
  fun anOlderLayerWithOnlyAKeyColumnBelongsToTheOneSpatialLayer() {
    val one = layers("""[{"id":"a","geometryType":"Point"},{"id":"t","parentFkColumn":"a_gid"}]""")
    assertEquals("a", RelatedLinks.fromDataLayer("dl", one).single().parentLayerKey)
    val two = layers("""[{"id":"a","geometryType":"Point"},{"id":"b","geometryType":"Polygon"},{"id":"t","parentFkColumn":"a_gid"}]""")
    assertTrue(RelatedLinks.fromDataLayer("dl", two).isEmpty())
  }

  @Test
  fun badLinksAreLeftOut() {
    val bad = layers(
      """[{"id":"a","geometryType":"Point"},
          {"id":"self","parentLayerId":"self","parentFkColumn":"k"},
          {"id":"gone","parentLayerId":"nowhere","parentFkColumn":"k"},
          {"id":"sql","parentLayerId":"a","parentFkColumn":"k; drop"}]""",
    )
    assertTrue(RelatedLinks.fromDataLayer("dl", bad).isEmpty())
  }

  @Test
  fun linksRoundTripAndAreFoundByLayer() {
    val links = RelatedLinks.fromDataLayer("dl", stormwater)
    val back = RelatedLinks.decode(RelatedLinks.encode(links))
    assertEquals(links, back)
    assertEquals(emptyList<RelatedLink>(), RelatedLinks.decode(null))
    assertEquals(emptyList<RelatedLink>(), RelatedLinks.decode("not json"))
    assertEquals(2, RelatedLinks.childrenOf(back, "dl", "sites").size)
    assertEquals(0, RelatedLinks.childrenOf(back, "other", "sites").size)
    assertEquals("site_gid", RelatedLinks.parentLinkOf(back, "dl", "visits")?.fkColumn)
    assertNull(RelatedLinks.parentLinkOf(back, "dl", "sites"))
    assertEquals("related:c1", RelatedLinks.key("c1"))
  }

  @Test
  fun keysCompareInTheServersSpelling() {
    val link = RelatedLinks.fromDataLayer("dl", stormwater)[0]
    val id = "6f1c2a7e-0b1d-4c2e-9f3a-1b2c3d4e5f60"
    assertTrue(RelatedLinks.belongsTo(props("""{"site_gid":"{6F1C2A7E-0B1D-4C2E-9F3A-1B2C3D4E5F60}"}"""), link, id))
    assertTrue(RelatedLinks.belongsTo(props("""{"site_gid":"$id"}"""), link, "{${id.uppercase()}}"))
    assertFalse(RelatedLinks.belongsTo(props("""{"site_gid":"other"}"""), link, id))
    assertFalse(RelatedLinks.belongsTo(props("""{"site_gid":null}"""), link, id))
    assertFalse(RelatedLinks.belongsTo(props("""{}"""), link, id))
    // Not a GUID: left as it is.
    assertEquals("Site-12", RelatedLinks.normalizeKey("Site-12"))
  }

  @Test
  fun relatedTablesAreNotOfferedOnTheirOwn() {
    val links = RelatedLinks.fromDataLayer("dl", stormwater)
    fun layer(key: String, geometry: String?) = LayerEntity(
      collectionId = "c", dataLayerId = "dl", layerKey = key, label = key, geometryType = geometry, fieldsJson = "[]",
      schemaHash = "h", editingPolicy = "all-rows", addable = true, boundFormItemId = null,
    )
    val all = listOf(layer("sites", "Point"), layer("visits", null), layer("notes", null), layer("crew", null))
    assertEquals(listOf("sites", "crew"), RelatedLinks.withoutChildren(all, links).map { it.layerKey })
    assertEquals(listOf("sites", "crew"), CollectionEntryRules.formTargets(all, links).map { it.layerKey })
    // A map whose spatial layer is read-only stays map-first: its related table does not make it form-first.
    val readOnly = listOf(layer("sites", "Point").copy(addable = false), layer("visits", null))
    val data = Json.parseToJsonElement("""{"mapId":"m"}""").jsonObject
    assertEquals(CollectionEntry.Map, CollectionEntryRules.resolve(data, readOnly, links))
    assertEquals(CollectionEntry.Form, CollectionEntryRules.resolve(data, readOnly))
  }

  @Test
  fun aDeleteTakesEveryTableButKeep() {
    val links = RelatedLinks.fromDataLayer(
      "dl",
      layers(
        """[{"id":"sites","geometryType":"Point"},
            {"id":"visits","parentLayerId":"sites","parentFkColumn":"k","onParentDelete":"block"},
            {"id":"notes","parentLayerId":"sites","parentFkColumn":"k"},
            {"id":"history","parentLayerId":"sites","parentFkColumn":"k","onParentDelete":"keep"}]""",
      ),
    )
    assertEquals(listOf("visits", "notes"), RelatedLinks.cascadesFrom(links, "dl", "sites").map { it.childLayerKey })
    assertTrue(RelatedLinks.cascadesFrom(links, "dl", "visits").isEmpty())
  }

  @Test
  fun theLikeSearchLooksForTheBareKeyEscaped() {
    assertEquals("6f1c2a7e-0b1d-4c2e-9f3a-1b2c3d4e5f60", RelatedLinks.likeText("{6F1C2A7E-0B1D-4C2E-9F3A-1B2C3D4E5F60}"))
    assertEquals("a\\%b\\_c\\\\d", RelatedLinks.likeText("a%b_c\\d"))
  }
}
