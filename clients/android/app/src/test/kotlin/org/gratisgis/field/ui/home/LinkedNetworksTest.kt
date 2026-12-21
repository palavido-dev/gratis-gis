// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.core.network.ItemSummary
import org.junit.Assert.assertEquals
import org.junit.Test

class LinkedNetworksTest {
  private fun item(data: JsonObject?) = ItemSummary(id = "c", title = "c", type = "data_collection", data = data)
  private fun linked(value: kotlinx.serialization.json.JsonElement) = hasLinkedNetwork(item(JsonObject(mapOf("networkId" to value))))

  @Test fun aCollectionWithANetworkIdIsLinked() = assertEquals(true, linked(JsonPrimitive("n1")))

  @Test fun nothingElseCounts() {
    assertEquals(false, linked(JsonNull))
    assertEquals(false, linked(JsonPrimitive("")))
    assertEquals(false, linked(JsonPrimitive(5)))
    assertEquals(false, hasLinkedNetwork(item(JsonObject(emptyMap()))))
    assertEquals(false, hasLinkedNetwork(item(null)))
  }
}
