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
        {"value":"blsa","label":"Black sage"},{"value":"deer","label":"Deerweed"},{"value":"bare","label":"Bare ground"},{"value":"oth","label":"Other"}]},
      {"id":"cover","type":"number","label":"Cover","min":0,"max":100},
      {"id":"height","type":"number","label":"Height","min":0,"max":30},
      {"id":"count","type":"integer","label":"Count"},
      {"id":"condition","type":"select-one","label":"Condition","choices":[
        {"value":"h","label":"Healthy"},{"value":"s","label":"Stressed"},{"value":"d","label":"Dead"},{"value":"o2","label":"Other"}]},
      {"id":"flowering","type":"boolean","label":"Flowering"},
      {"id":"pid","type":"integer","label":"Point ID"},
      {"id":"rv","type":"boolean","label":"Repeat visit"},
      {"id":"comments","type":"text","label":"Comments"},
      {"id":"area","type":"number","label":"Area","calculate":"cover * height"},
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
    assertEquals(listOf("species", "cover", "height", "count", "condition", "flowering", "pid", "rv", "comments"), vocab.fields.map { it.id })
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
    // Left-over words after a number that are not an answer make the whole phrase unusable: nothing is shortened.
    assertEquals(listOf("condition" to "d"), answers("count 7 blah condition dead"))
  }

  @Test
  fun aNewPointOrDoneEmptiesWhatIsAlreadyAnswered() {
    // Cover is answered on the open point, so a bare 40 goes to height; after "point" it goes to cover again.
    assertEquals(listOf("height" to "20"), answers("twenty", setOf("cover")))
    assertEquals(listOf("cover" to "20"), answers("point twenty", setOf("cover")))
  }

  // Opus review of slice 1 (Dec 19): every phrase that used to store a confident wrong value.
  private fun rejected(text: String) = parser.parse(text).none { it is VoiceCommand.Answer } &&
    parser.parse(text).any { it is VoiceCommand.Unrecognized }

  @Test
  fun malformedNumbersAreRejectedNotAddedUp() {
    for (t in listOf("cover forty forty", "cover thirty forty", "height three ten", "count twenty thirty", "cover forty two three", "count to five")) {
      assertTrue(t, rejected(t))
    }
    assertEquals(listOf("count" to "5"), answers("count five"))
    assertEquals(listOf("cover" to "45"), answers("cover forty five"))
    assertEquals(listOf("cover" to "45"), answers("cover four five"))
  }

  @Test
  fun hundredAndWorksAndIsNeverShortened() {
    assertEquals(105.0, SpokenNumbers.parse(listOf("one", "hundred", "and", "five"))!!, 0.0)
    assertEquals(150.0, SpokenNumbers.parse(listOf("one", "hundred", "and", "fifty"))!!, 0.0)
    assertTrue(rejected("cover one hundred and five"))
    assertTrue(rejected("cover one hundred and fifty"))
    assertEquals(listOf("count" to "105"), answers("count one hundred and five"))
  }

  @Test
  fun pointNextToANumberIsADecimalPointNotANewPoint() {
    assertEquals(listOf("height" to "0.5"), answers("height point five"))
    assertTrue(parser.parse("height point five").none { it == VoiceCommand.NewPoint })
    assertTrue(rejected("height two point"))
    assertTrue(rejected("height two point five meters"))
    assertTrue(parser.parse("height two point five meters").none { it is VoiceCommand.Answer || it == VoiceCommand.NewPoint })
    assertTrue(parser.parse("height two point").none { it == VoiceCommand.NewPoint })
  }

  @Test
  fun unitWordsAreNotDropped() {
    assertTrue(rejected("height 30 centimeters"))
    assertTrue(rejected("height three meters"))
    assertEquals(listOf("cover" to "40"), answers("cover 40 percent"))
  }

  @Test
  fun yesNoMustBeExactlyYesOrNo() {
    assertTrue(rejected("flowering not sure"))
    assertTrue(rejected("flowering no wait yes"))
    assertTrue(rejected("flowering maybe"))
    assertEquals(listOf("flowering" to "true"), answers("flowering yes"))
    assertEquals(listOf("flowering" to "false"), answers("flowering not present"))
  }

  @Test
  fun aBareWordMustMatchExactlyNotApproximately() {
    assertTrue(rejected("head"))
    assertTrue(rejected("dad"))
    assertEquals(listOf("condition" to "d"), answers("dead"))
    assertEquals(listOf("condition" to "d"), answers("condition deed"))
  }

  @Test
  fun aBareEntryOnTwoListsAsksWhichField() {
    val c = parser.parse("other").single() as VoiceCommand.Unrecognized
    assertTrue(c.reason, c.reason.startsWith("which field"))
    assertEquals(listOf("species" to "oth"), answers("species other"))
  }

  @Test
  fun fieldNamesBeatCommandWords() {
    assertEquals(listOf("pid" to "7"), answers("point id seven"))
    assertEquals(listOf("rv" to "true"), answers("repeat visit yes"))
    assertEquals(listOf<VoiceCommand>(VoiceCommand.NewPoint), parser.parse("point"))
    assertEquals(listOf<VoiceCommand>(VoiceCommand.Repeat), parser.parse("repeat"))
  }

  @Test
  fun twoQuestionsWithTheSameNameAreNotOfferedByVoice() {
    val v = VoiceVocabulary(
      listOf(
        VoiceField("a", "Height", "height", VoiceKind.NUMBER),
        VoiceField("b", "Height", "height", VoiceKind.NUMBER),
        VoiceField("c", "Cover", "cover", VoiceKind.NUMBER),
      ),
    )
    assertEquals(listOf("c"), v.fields.map { it.id })
  }

  @Test
  fun commandsAreNotSpellingCorrected() {
    val summit = parser.parse("summit").single()
    assertTrue(summit is VoiceCommand.Unrecognized)
    assertTrue(parser.parse("cause").single() is VoiceCommand.Unrecognized)
    // A near-miss field name is still understood.
    assertEquals(listOf("height" to "3"), answers("hight three"))
  }

  @Test
  fun freeTextIsKeptExactlyAsHeard() {
    assertEquals(listOf("comments" to "weight of the plant"), answers("comments weight of the plant"))
    assertEquals(listOf("comments" to "lots of lichen"), answers("comments lots of lichen"))
  }

  @Test
  fun hiddenReadOnlyAndCalculatedQuestionsAreNotFilled() {
    // Cover is hidden right now: a bare number goes to height (max 30), and naming cover is refused with a reason.
    val ctx = ParseContext(emptySet(), setOf("height", "count", "species", "condition", "flowering", "comments", "pid", "rv"))
    val bare = parser.parse("twenty", ctx).single() as VoiceCommand.Answer
    assertEquals("height", bare.field.id)
    val named = parser.parse("cover forty", ctx).single() as VoiceCommand.Unrecognized
    assertTrue(named.reason, named.reason.contains("not open"))
    assertTrue("area" !in vocab.fields.map { it.id })
  }

  @Test
  fun aDecimalCommaIsRejectedAndThousandsCommasAreNot() {
    assertTrue(rejected("count 2,5"))
    assertEquals(listOf("count" to "1200"), answers("count 1,200"))
  }

  @Test
  fun aPhraseCanBeCutAtPointAndTheRestHandedOn() {
    val split = parser.parseSplit("cover forty point height three species black sage", ParseContext(), stopAtPoint = true)
    assertEquals(listOf("cover"), split.commands.filterIsInstance<VoiceCommand.Answer>().map { it.field.id })
    assertTrue(split.commands.last() == VoiceCommand.NewPoint)
    assertEquals("height three species black sage", split.tail)
    // On the bare map the same words are said to a parser that knows no fields; the tail is still handed on whole.
    val bare = VoiceParser(VoiceVocabulary(emptyList())).parseSplit("point cover forty", ParseContext(), stopAtPoint = true)
    assertTrue(bare.commands.single() == VoiceCommand.NewPoint)
    assertEquals("cover forty", bare.tail)
    // "two point five" is a number, not a point, and "point" alone has no tail.
    assertEquals(null, parser.parseSplit("height two point five", ParseContext(), stopAtPoint = true).tail)
    assertEquals(null, parser.parseSplit("point", ParseContext(), stopAtPoint = true).tail)
  }
}
