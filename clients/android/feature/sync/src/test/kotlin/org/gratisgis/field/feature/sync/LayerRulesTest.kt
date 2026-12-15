// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class LayerRulesTest {
  private fun arr(s: String) = Json.parseToJsonElement(s)

  @Test
  fun keepsOnlyEnabledLinkRules() {
    val rules = arr(
      """[{"id":"a","kind":"link","field":"park_gid"},{"id":"b","kind":"calculate"},{"id":"c","kind":"link","enabled":false},{"id":"d","kind":"constraint"}]""",
    )
    assertEquals(listOf("a"), LayerRules.linkRules(rules).map { (it["id"] as JsonPrimitive).content })
    assertTrue(LayerRules.linkRules(null).isEmpty())
    assertTrue(LayerRules.linkRules(JsonPrimitive("x")).isEmpty())
  }

  @Test
  fun roundTripsTheStoredRulesAndToleratesGarbage() {
    val stored = mapOf(LayerRules.layerKey("dl", "amenities") to arr("""[{"id":"a","kind":"link"}]"""))
    assertEquals(stored, LayerRules.decode(LayerRules.encode(stored)))
    assertTrue(LayerRules.decode(null).isEmpty())
    assertTrue(LayerRules.decode("not json").isEmpty())
    assertEquals(1, LayerRules.decode(LayerRules.encode(stored)).values.single().jsonArray.size)
  }
}
