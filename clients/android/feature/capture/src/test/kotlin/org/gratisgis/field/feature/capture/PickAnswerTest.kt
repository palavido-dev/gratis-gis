// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.feature.map.LatLon
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull

class PickAnswerTest {
  private val here = LatLon(35.0, -80.0)

  @Test
  fun anAnswerHoldsTheReferenceAndNothingElse() {
    val made = PickAnswer.toAnswer("item", "layer", "f1")
    assertEquals(setOf("itemId", "layerKey", "featureId"), made.keys)
    assertEquals(PickAnswer.Pick("item", "layer", "f1"), PickAnswer.read(made))
  }

  @Test
  fun readsTheMarkThePortalWrites() {
    val stored = Json.parseToJsonElement("""{"itemId":"i","layerKey":"k","featureId":"f","unavailable":true}""")
    assertTrue(PickAnswer.read(stored)!!.unavailable)
    assertNull(PickAnswer.read(Json.parseToJsonElement("""{"itemId":"i"}""")))
    assertNull(PickAnswer.read(null))
  }

  @Test
  fun theNameIsTheFirstFilledTextOrNumberWithoutSystemKeys() {
    val p = Json.parseToJsonElement("""{"_global_id":"x","a":"  ","b":null,"c":" Pump 4 ","d":"later"}""").jsonObject
    assertEquals("Pump 4", PickAnswer.label(p))
    val long = Json.parseToJsonElement("""{"a":"${"x".repeat(80)}"}""").jsonObject
    assertEquals(60, PickAnswer.label(long)!!.length)
    assertNull(PickAnswer.label(Json.parseToJsonElement("""{"_a":"x"}""").jsonObject))
  }

  @Test
  fun aFieldCalledNameWinsAndOtherwiseTheLayersFieldOrderDecidesNotTheStoredKeyOrder() {
    val props = Json.parseToJsonElement("""{"id":"A-1","asset_type":"Valve","name":"Main valve","d":"2026-01-01"}""").jsonObject
    assertEquals("Main valve", PickAnswer.label(props, listOf("asset_type", "id", "name")))
    val plain = Json.parseToJsonElement("""{"id":"A-1","asset_type":"Valve","n":7,"g":"123e4567-e89b-12d3-a456-426614174000"}""").jsonObject
    assertEquals("Valve", PickAnswer.label(plain, listOf("asset_type", "id")))
    assertEquals("A-1", PickAnswer.label(plain, listOf("id", "asset_type")))
    assertNull(PickAnswer.label(Json.parseToJsonElement("""{"n":7,"ok":true}""").jsonObject))
  }

  @Test
  fun theListIsNearestFirstAndFeaturesWithoutAPlaceComeLast() {
    val all = listOf(
      PickAnswer.Candidate("far", "Far", LatLon(35.5, -80.0)),
      PickAnswer.Candidate("none", "None", null),
      PickAnswer.Candidate("near", "Near", LatLon(35.001, -80.0)),
    )
    assertEquals(listOf("near", "far", "none"), PickAnswer.rank(all, "", here).map { it.id })
    assertEquals(listOf("far", "near", "none"), PickAnswer.rank(all, "", null).map { it.name.lowercase() }.map { it })
  }

  @Test
  fun searchMatchesNamesAndValuesAndIsCappedToTheLimit() {
    val all = (1..80).map { PickAnswer.Candidate("$it", "Hydrant $it", null, haystack = if (it == 7) "needs paint" else "") }
    assertEquals(listOf("7"), PickAnswer.rank(all, "PAINT", null).map { it.id })
    assertEquals(PickAnswer.LIST_LIMIT, PickAnswer.rank(all, "", null).size)
  }

  @Test
  fun aFeatureGetsAPlaceFromItsGeometry() {
    val g = Json.parseToJsonElement("""{"type":"LineString","coordinates":[[-80,35],[-80,36]]}""")
    val at = PickAnswer.representativePoint(g)!!
    assertEquals(35.5, at.lat, 1e-9)
    assertNull(PickAnswer.representativePoint(null))
  }

  @Test
  fun everySharedSearchTextCaseGivesTheSameTextAsTheOtherPhone() {
    var dir: File? = File(System.getProperty("user.dir")).absoluteFile
    var file: File? = null
    while (dir != null && file == null) {
      File(dir, "fixtures/pick-search-text-cases.json").takeIf { it.exists() }?.let { file = it }
      dir = dir.parentFile
    }
    val cases = Json.parseToJsonElement(file!!.readText()).jsonObject["cases"] as JsonArray
    assertTrue(cases.size >= 6)
    for (c in cases) {
      val o = c.jsonObject
      val fields = (o["fields"] as JsonArray).map { (it as JsonPrimitive).content }
      val expected = (o["expected"] as JsonPrimitive).content
      assertEquals(o["why"].toString(), expected, PickAnswer.searchText(o["properties"]!!.jsonObject, fields))
      // The index and the portal's answer both use the same rule.
      val feature = buildJsonObject { put("properties", o["properties"]!!) }.toString()
      assertEquals(expected, PickSource.localCandidate("id", feature, fields)?.haystack)
    }
  }

  @Test
  fun everySharedNameCaseGivesTheSameNameAsTheWebAndTheOtherPhone() {
    var dir: File? = File(System.getProperty("user.dir")).absoluteFile
    var file: File? = null
    while (dir != null && file == null) {
      File(dir, "fixtures/feature-name-cases.json").takeIf { it.exists() }?.let { file = it }
      dir = dir.parentFile
    }
    val cases = Json.parseToJsonElement(file!!.readText()).jsonObject["cases"] as JsonArray
    assertTrue(cases.size > 10)
    for (c in cases) {
      val o = c.jsonObject
      val fields = (o["fields"] as JsonArray).map { (it as JsonPrimitive).content }
      val expected = (o["expected"] as? JsonPrimitive)?.takeIf { it !is JsonNull }?.contentOrNull
      assertEquals(o["why"].toString(), expected, PickAnswer.label(o["properties"]!!.jsonObject, fields))
    }
  }
}
