// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceParserTest {
  private val schema = """
    {"title":"Transect","questions":[
      {"id":"species","type":"select-one","label":"Species","choices":[
        {"value":"cobr","label":"Coyote brush"},{"value":"casa","label":"California sagebrush"},
        {"value":"blsa","label":"Black sage"},{"value":"deer","label":"Deerweed"},{"value":"bare","label":"Bare ground"}]},
      {"id":"cover","type":"number","label":"Cover","min":0,"max":100},
      {"id":"height","type":"number","label":"Height","min":0,"max":30},
      {"id":"count","type":"integer","label":"Count"},
      {"id":"condition","type":"select-one","label":"Condition","choices":[
        {"value":"h","label":"Healthy"},{"value":"s","label":"Stressed"},{"value":"d","label":"Dead"}]},
      {"id":"flowering","type":"boolean","label":"Flowering"},
      {"id":"when","type":"date","label":"Date"},
      {"id":"pics","type":"photo","label":"Photos"}
    ]}
  """.trimIndent()

  private val vocab = VoiceVocabulary.from(FormModelParser.parse(Json.parseToJsonElement(schema).jsonObject))
  private val parser = VoiceParser(vocab)

  private fun answers(text: String, filled: Set<String> = emptySet()): List<Pair<String, String>> =
    parser.parse(text, ParseContext(filled)).filterIsInstance<VoiceCommand.Answer>()
      .map { it.field.id to (it.value as JsonPrimitive).content }

  @Test
  fun vocabularyIsBuiltFromTheFormAndSkipsWhatVoiceCannotFill() {
    assertEquals(listOf("species", "cover", "height", "count", "condition", "flowering"), vocab.fields.map { it.id })
    assertTrue("coyote brush" in vocab.hints)
    assertTrue("cover" in vocab.hints)
  }

  @Test
  fun numbersInWordsAndDigits() {
    assertEquals(40.0, SpokenNumbers.parse(listOf("forty"))!!, 0.0)
    assertEquals(45.0, SpokenNumbers.parse(listOf("forty", "five"))!!, 0.0)
    assertEquals(45.0, SpokenNumbers.parse(listOf("four", "five"))!!, 0.0)
    assertEquals(2.5, SpokenNumbers.parse(listOf("two", "point", "five"))!!, 0.0)
    assertEquals(2.5, SpokenNumbers.parse(listOf("two", "and", "a", "half"))!!, 0.0)
    assertEquals(150.0, SpokenNumbers.parse(listOf("one", "hundred", "fifty"))!!, 0.0)
  }

  @Test
  fun valuesAreStoredAsTheEngineExpectsThem() {
    val a = parser.parse("species coyote brush cover forty flowering yes count 3").filterIsInstance<VoiceCommand.Answer>()
    assertEquals(JsonPrimitive("cobr"), a[0].value)
    assertEquals("Coyote brush", a[0].shown)
    assertEquals(JsonPrimitive(40L), a[1].value)
    assertEquals(JsonPrimitive(true), a[2].value)
    assertEquals(JsonPrimitive(3L), a[3].value)
  }

  @Test
  fun pointIsACommandUnlessItIsADecimalPoint() {
    assertEquals(listOf<VoiceCommand>(VoiceCommand.NewPoint), parser.parse("point"))
    assertEquals(listOf("height" to "2.5"), answers("height two point five"))
    assertEquals(listOf("cover" to "40", "height" to "2.5"), answers("point cover forty height two point five"))
  }

  @Test
  fun pickListsSnapToTheNearestEntry() {
    assertEquals(listOf("species" to "cobr"), answers("species covote bush"))
    assertEquals(listOf("species" to "cobr"), answers("species coyote"))
    assertEquals(listOf("species" to "casa"), answers("species california sage brush"))
    assertTrue(parser.parse("species purple unicorn").single() is VoiceCommand.Unrecognized)
  }

  @Test
  fun outOfRangeAndWrongTypeAreRejectedNotStored() {
    assertTrue(parser.parse("cover one hundred fifty").single() is VoiceCommand.Unrecognized)
    assertTrue(parser.parse("count two point five").single() is VoiceCommand.Unrecognized)
    assertTrue(parser.parse("height").single() is VoiceCommand.Unrecognized)
  }

  @Test
  fun commands() {
    assertEquals(listOf<VoiceCommand>(VoiceCommand.Undo), parser.parse("undo"))
    assertEquals(listOf<VoiceCommand>(VoiceCommand.Undo), parser.parse("scratch that"))
    assertEquals(listOf<VoiceCommand>(VoiceCommand.Repeat), parser.parse("read back"))
    assertEquals(listOf<VoiceCommand>(VoiceCommand.Repeat), parser.parse("reread"))
    assertEquals(listOf<VoiceCommand>(VoiceCommand.Repeat), parser.parse("read it back"))
    for (w in listOf("done", "save", "submit")) assertEquals(listOf<VoiceCommand>(VoiceCommand.Done), parser.parse(w))
    assertTrue(parser.parse("next").single() is VoiceCommand.Unrecognized)
    assertEquals(VoiceCommand.Note("lots of lichen here"), parser.parse("note lots of lichen here").single())
    assertEquals(VoiceCommand.Note(""), parser.parse("notes").single())
  }

  @Test
  fun bareSpeciesAndBareNumberGoToTheRightField() {
    assertEquals(listOf("species" to "cobr"), answers("Coyote brush"))
    assertEquals(
      listOf("cover" to "40", "height" to "2.5", "count" to "3", "condition" to "h", "flowering" to "true"),
      answers("40 height 2.5 count 3 condition healthy flowering yes"),
    )
    assertEquals(listOf("height" to "7"), answers("seven", setOf("cover")))
    assertTrue(parser.parse("40").single().let { it is VoiceCommand.Answer && it.assumed })
    assertTrue(parser.parse("for").single() is VoiceCommand.Unrecognized)
  }

  @Test
  fun pluralsAndNearMissesOfFieldNamesStillParse() {
    assertEquals(
      listOf("species" to "blsa", "cover" to "90", "height" to "10.3", "count" to "245", "condition" to "s", "flowering" to "false"),
      answers("Species Black Sage cover 90 height 10.3 count 245 conditions stressed flowering no"),
    )
    assertEquals(listOf("height" to "3"), answers("hight three"))
  }

  @Test
  fun aBadTokenDoesNotSwallowTheNextField() {
    assertEquals(listOf("count" to "245", "condition" to "s"), answers("count 245 stressed"))
    assertEquals(listOf("count" to "7", "condition" to "d"), answers("count 7 blah condition dead"))
  }

  @Test
  fun aNewPointOrDoneEmptiesWhatIsAlreadyAnswered() {
    // Cover is answered on the open point, so a bare 40 goes to height; after "point" it goes to cover again.
    assertEquals(listOf("height" to "40"), answers("forty", setOf("cover")))
    assertEquals(listOf("cover" to "40"), answers("point forty", setOf("cover")))
  }
}
