// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import kotlinx.serialization.json.Json
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class PickSourcesTest {
  private fun questions(text: String) = Json.parseToJsonElement(text)

  @Test
  fun wantedFindsEachPickQuestionAtAnyDepthOnce() {
    val q = questions(
      """[{"type":"text"},
          {"type":"pick-feature","sourceItemId":"a","sourceLayerKey":"parcels"},
          {"type":"group","children":[{"type":"pick-feature","sourceItemId":"b"},{"type":"pick-feature","sourceItemId":"a","sourceLayerKey":"parcels"}]},
          {"type":"pick-feature","sourceItemId":""}]""",
    )
    assertEquals(listOf(PickSources.Wanted("a", "parcels"), PickSources.Wanted("b", null)), PickSources.wanted(q))
  }

  @Test
  fun sourcesRoundTripAndBecomeLayersWithTheirCursor() {
    val s = PickSources.Source("a", "parcels", "Parcels", """[{"name":"name"}]""", syncVersion = 42L, featureCount = 7)
    val back = PickSources.decode(PickSources.encode(listOf(s)))
    assertEquals(listOf(s), back)
    val layer = back.single().asLayer("c1")
    assertEquals(42L, layer.syncVersion)
    assertEquals("c1", layer.collectionId)
    assertEquals(false, layer.addable)
    assertNull(layer.boundFormItemId)
  }

  @Test
  fun anUnreadableStoredListReadsAsNoSources() {
    assertEquals(emptyList<PickSources.Source>(), PickSources.decode("not json"))
    assertEquals(emptyList<PickSources.Source>(), PickSources.decode(null))
  }

  @Test
  fun aBigLayerIsNamedByItemAndLayerAndSizedInWholeMegabytes() {
    assertEquals("a:parcels", PickSources.layerId("a", "parcels"))
    assertEquals("picksrcmore:c1", PickSources.choicesKey("c1"))
    assertEquals(1L, PickSources.approxMegabytes(10))
    assertEquals(97L, PickSources.approxMegabytes(50_000))
  }
}
