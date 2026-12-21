// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.core.network.ItemSummary
import org.junit.Assert.assertEquals
import org.junit.Test

class LinkedNetworksTest {
  private fun item(id: String, data: JsonObject?) = ItemSummary(id = id, title = id, type = "data_collection", data = data)

  @Test fun collectsTheNetworksCollectionsAreLinkedTo() {
    val items = listOf(
      item("a", JsonObject(mapOf("networkId" to JsonPrimitive("n1")))),
      item("b", JsonObject(mapOf("networkId" to JsonPrimitive("n2")))),
      item("c", JsonObject(mapOf("networkId" to JsonNull))),
      item("d", JsonObject(mapOf("networkId" to JsonPrimitive("")))),
      item("e", JsonObject(mapOf("networkId" to JsonPrimitive(5)))),
      item("f", null),
    )
    assertEquals(setOf("n1", "n2"), linkedNetworkIds(items))
  }
}
