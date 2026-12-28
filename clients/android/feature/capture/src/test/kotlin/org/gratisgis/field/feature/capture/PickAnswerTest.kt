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
    val p = Json.parseToJsonElement("""{"_global_id":"x","a":"  ","b":null,"c":" Pump 4 ","d":9}""").jsonObject
    assertEquals("Pump 4", PickAnswer.label(p))
    val long = Json.parseToJsonElement("""{"a":"${"x".repeat(80)}"}""").jsonObject
    assertEquals(60, PickAnswer.label(long)!!.length)
    assertNull(PickAnswer.label(Json.parseToJsonElement("""{"_a":"x"}""").jsonObject))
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
  fun likeWildcardsInASearchAreLiteral() {
    assertEquals("50\\% off\\_x", PickAnswer.likeText(" 50% off_x "))
    assertFalse(PickAnswer.likeText("a").contains("%"))
  }
}
