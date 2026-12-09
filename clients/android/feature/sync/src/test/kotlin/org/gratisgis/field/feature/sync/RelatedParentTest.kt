// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class RelatedParentTest {
  private val link = RelatedLink("dl", "visits", "sites", "site_gid", "Sampling visit", "Sampling visits")

  @Test
  fun theParentRidesInTheDraftAndNeverReachesTheEngine() {
    val parent = RelatedParent("{ABCDEF12-0000-4000-8000-000000000001}", "Outfall 12")
    val saved = RelatedParent.stamp(Json.parseToJsonElement("""{"q":"a"}""").jsonObject, parent)
    assertEquals(parent, RelatedParent.read(saved))
    assertEquals(setOf("q"), RelatedParent.strip(saved).keys)
    assertNull(RelatedParent.read(JsonObject(emptyMap())))
    assertEquals(saved, RelatedParent.stamp(saved, null))
  }

  @Test
  fun theRecordCarriesTheParentsKeyAsTheServerKeepsIt() {
    val parent = RelatedParent("{ABCDEF12-0000-4000-8000-000000000001}", "Outfall 12")
    val out = parent.applyTo(Json.parseToJsonElement("""{"site_gid":"typed","sampler":"Dana"}""").jsonObject, link)
    assertEquals(JsonPrimitive("abcdef12-0000-4000-8000-000000000001"), out["site_gid"])
    assertEquals(JsonPrimitive("Dana"), out["sampler"])
  }
}
