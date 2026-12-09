// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test
import java.time.Instant

class InsertedCopyTest {
  private val geometry = Json.parseToJsonElement("""{"type":"Point","coordinates":[-81.6,38.3]}""")
  private val sent = Json.parseToJsonElement("""{"name":"Culvert","photo":[{"key":"k1"}]}""").jsonObject
  private val now = Instant.parse("2026-12-05T04:30:00Z")

  private fun props(f: JsonObject) = f.getValue("properties").jsonObject

  @Test
  fun theServersCopyIsKeptWithItsObservationIdAndCreator() {
    val server = Json.parseToJsonElement(
      """{"type":"Feature","id":"g1","geometry":{"type":"Point","coordinates":[-81.6,38.3]},
         "properties":{"name":"Culvert","_observation_id":"obs-1","_created_by":"user-a","_created_at":"2026-12-05T04:29:58Z"}}""",
    ).jsonObject
    val copy = InsertedCopy.build("g1", geometry, sent, server, "user-a", now)
    assertEquals("obs-1", props(copy)["_observation_id"]!!.jsonPrimitive.content)
    assertEquals("user-a", props(copy)["_created_by"]!!.jsonPrimitive.content)
    // The server's copy had no _global_id: it is added so the map and the details sheet find it.
    assertEquals("g1", props(copy)["_global_id"]!!.jsonPrimitive.content)
  }

  @Test
  fun withoutTheServersCopyItIsBuiltFromWhatWasSentWithTheCreatorAndTime() {
    val copy = InsertedCopy.build("g1", geometry, sent, null, "user-a", now)
    assertEquals("Feature", copy["type"]!!.jsonPrimitive.content)
    assertEquals("Culvert", props(copy)["name"]!!.jsonPrimitive.content)
    assertEquals("user-a", props(copy)["_created_by"]!!.jsonPrimitive.content)
    assertEquals("2026-12-05T04:30:00Z", props(copy)["_created_at"]!!.jsonPrimitive.content)
    assertEquals("g1", props(copy)["_global_id"]!!.jsonPrimitive.content)
    assertNull(props(copy)["_observation_id"])
  }

  @Test
  fun theFirstFeatureOfAnAnswerAndNoneForAnEmptyOne() {
    val one = Json.parseToJsonElement("""{"type":"FeatureCollection","features":[{"type":"Feature","id":"g1"}]}""")
    assertEquals("g1", InsertedCopy.firstFeature(one)!!["id"]!!.jsonPrimitive.contentOrNull)
    assertNull(InsertedCopy.firstFeature(Json.parseToJsonElement("""{"type":"FeatureCollection","features":[]}""")))
    assertNull(InsertedCopy.firstFeature(null))
  }
}
