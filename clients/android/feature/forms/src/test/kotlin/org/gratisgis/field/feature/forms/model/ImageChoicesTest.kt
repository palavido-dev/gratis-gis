// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.model

import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.add
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ImageChoicesTest {
  private fun question(multi: Boolean) = FormModelParser.parse(
    kotlinx.serialization.json.Json.parseToJsonElement(
      """{"title":"T","questions":[{"id":"q","type":"image-choice","label":"Q","multi":$multi,"choices":[
        {"value":"a","label":"Same"},{"value":"b","label":"Same"},{"value":"c","label":"Other"}]}]}""",
    ) as kotlinx.serialization.json.JsonObject,
  ).questions.single()

  @Test
  fun aSingleChoiceStoresTheValueAndTheSameTileAgainClearsIt() {
    val q = question(false)
    assertEquals(JsonPrimitive("a"), ImageChoices.tap(q, emptyList(), "a"))
    assertNull(ImageChoices.tap(q, listOf("a"), "a"))
    assertEquals(JsonPrimitive("b"), ImageChoices.tap(q, listOf("a"), "b"))
  }

  @Test
  fun aMultipleChoiceStoresValuesInTheOrderTheyWerePickedAndATapRemovesOne() {
    val q = question(true)
    val two = ImageChoices.tap(q, listOf("b"), "a") as JsonArray
    assertEquals(listOf("b", "a"), two.map { (it as JsonPrimitive).content })
    val one = ImageChoices.tap(q, listOf("b", "a"), "b") as JsonArray
    assertEquals(listOf("a"), one.map { (it as JsonPrimitive).content })
    assertNull(ImageChoices.tap(q, listOf("a"), "a"))
  }

  @Test
  fun twoChoicesWithTheSameLabelAreToldApartByValue() {
    val q = question(true)
    assertEquals(listOf("a", "b"), ImageChoices.held(q, buildJsonArray { add("a"); add("b") }))
    assertEquals(listOf("b"), ImageChoices.held(q, buildJsonArray { add("b") }))
  }

  @Test
  fun heldValuesReadTheStoredShapeOfEachKindAndDropRepeats() {
    assertEquals(listOf("c"), ImageChoices.held(question(false), JsonPrimitive("c")))
    assertEquals(emptyList<String>(), ImageChoices.held(question(false), null))
    assertEquals(emptyList<String>(), ImageChoices.held(question(false), JsonNull))
    assertEquals(emptyList<String>(), ImageChoices.held(question(false), JsonPrimitive("")))
    assertEquals(listOf("a"), ImageChoices.held(question(true), buildJsonArray { add("a"); add("a") }))
  }

  @Test
  fun aValueTheAuthorRemovedIsKeptShownAndCanBeTakenOut() {
    val q = question(true)
    val held = ImageChoices.held(q, buildJsonArray { add("a"); add("gone") })
    assertEquals(listOf("a", "gone"), held)
    assertEquals(listOf("gone"), ImageChoices.removed(q, held))
    assertTrue(ImageChoices.isChoice(q, "a"))
    val after = ImageChoices.without(q, held, "gone") as JsonArray
    assertEquals(listOf("a"), after.map { (it as JsonPrimitive).content })
    assertNull(ImageChoices.without(q, listOf("gone"), "gone"))
    assertNull(ImageChoices.without(question(false), listOf("gone"), "gone"))
  }
}
