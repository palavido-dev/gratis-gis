// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.voicespike

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceParserTest {
  private fun sets(text: String): List<Pair<String, String>> =
    VoiceParser.parse(text).filterIsInstance<VoiceEvent.SetField>().map { it.field.key to it.value }

  @Test
  fun numbersInWordsAndDigits() {
    assertEquals(40.0, SpokenNumbers.parse(listOf("forty"))!!, 0.0)
    assertEquals(45.0, SpokenNumbers.parse(listOf("forty", "five"))!!, 0.0)
    assertEquals(45.0, SpokenNumbers.parse(listOf("four", "five"))!!, 0.0)
    assertEquals(14.0, SpokenNumbers.parse(listOf("fourteen"))!!, 0.0)
    assertEquals(100.0, SpokenNumbers.parse(listOf("one", "hundred"))!!, 0.0)
    assertEquals(2.5, SpokenNumbers.parse(listOf("two", "point", "five"))!!, 0.0)
    assertEquals(2.5, SpokenNumbers.parse(listOf("two", "and", "a", "half"))!!, 0.0)
    assertEquals(2.25, SpokenNumbers.parse(listOf("2", "point", "2", "5"))!!, 0.0)
    assertEquals(2.5, SpokenNumbers.parse(listOf("2.5"))!!, 0.0)
    assertEquals(40.0, SpokenNumbers.parse(listOf("40", "percent"))!!, 0.0)
    assertNull(SpokenNumbers.parse(listOf("coyote")))
  }

  @Test
  fun pointIsACommandUnlessItIsADecimalPoint() {
    assertEquals(listOf<VoiceEvent>(VoiceEvent.NewPoint), VoiceParser.parse("point"))
    assertEquals(listOf("height" to "2.5"), sets("height two point five"))
    val events = VoiceParser.parse("point cover forty height two point five")
    assertTrue(events.first() is VoiceEvent.NewPoint)
    assertEquals(listOf("cover" to "40", "height" to "2.5"), sets("point cover forty height two point five"))
  }

  @Test
  fun severalFieldsInOnePhrase() {
    assertEquals(
      listOf("species" to "coyote brush", "cover" to "40", "count" to "3"),
      sets("species coyote brush cover forty count three"),
    )
  }

  @Test
  fun pickListsSnapToTheNearestEntry() {
    assertEquals(listOf("species" to "coyote brush"), sets("species covote bush"))
    assertEquals(listOf("species" to "coyote brush"), sets("species coyote"))
    assertEquals(listOf("species" to "california sagebrush"), sets("species california sage brush"))
    val bad = VoiceParser.parse("species purple unicorn")
    assertTrue(bad.single() is VoiceEvent.Unrecognized)
  }

  @Test
  fun outOfRangeAndWrongTypeAreRejectedNotStored() {
    assertTrue(VoiceParser.parse("cover one hundred fifty").single() is VoiceEvent.Unrecognized)
    assertTrue(VoiceParser.parse("count two point five").single() is VoiceEvent.Unrecognized)
    assertTrue(VoiceParser.parse("height").single() is VoiceEvent.Unrecognized)
  }

  @Test
  fun commands() {
    assertEquals(listOf<VoiceEvent>(VoiceEvent.Undo), VoiceParser.parse("undo"))
    assertEquals(listOf<VoiceEvent>(VoiceEvent.Undo), VoiceParser.parse("scratch that"))
    assertEquals(listOf<VoiceEvent>(VoiceEvent.Repeat), VoiceParser.parse("read back"))
    assertEquals(listOf<VoiceEvent>(VoiceEvent.Next), VoiceParser.parse("save"))
    assertEquals(listOf<VoiceEvent>(VoiceEvent.Next), VoiceParser.parse("submit"))
    assertTrue(VoiceParser.parse("next").single() is VoiceEvent.Unrecognized)
    assertEquals(listOf<VoiceEvent>(VoiceEvent.Next), VoiceParser.parse("done"))
    assertEquals(listOf<VoiceEvent>(VoiceEvent.Pause), VoiceParser.parse("pause"))
    assertEquals(VoiceEvent.Note("lots of lichen here"), VoiceParser.parse("note lots of lichen here").single())
    assertEquals(listOf("flowering" to "yes"), sets("flowering yes"))
    assertEquals(listOf("flowering" to "no"), sets("flowering no"))
  }

  @Test
  fun sessionDropsValuesAndUndoesThem() {
    val s = VoiceSession(requiredAccuracyM = 10f)
    val fix = Fix(1.0, 2.0, 3f, 100)
    var now = 0L
    fun say(text: String) = VoiceParser.parse(text).map { s.apply(it, fix, 0.9f, now++) }
    say("point")
    say("cover forty height two point five")
    assertEquals(2, s.current!!.values.size)
    say("undo")
    assertEquals(setOf("cover"), s.current!!.values.keys)
    say("cover fifty")
    say("undo")
    assertEquals("40", s.current!!.values.getValue("cover").value)
    say("undo")
    say("undo")
    assertNull(s.current)
    assertEquals(0, s.records.size)
  }

  @Test
  fun valueBeforeAnyPointIsRefusedAndBadFixIsFlagged() {
    val s = VoiceSession(requiredAccuracyM = 5f)
    val orphan = VoiceParser.parse("cover forty").map { s.apply(it, null, 0.9f, 0) }
    assertEquals(Cue.REJECTED, orphan.single().cue)
    assertEquals(1, s.orphanValues)
    val bad = s.apply(VoiceEvent.NewPoint, Fix(1.0, 2.0, 12f, 0), 0.9f, 1)
    assertEquals(Cue.BAD_FIX, bad.cue)
    assertTrue(s.current!!.belowRequirement)
  }

  // Matt's first outdoor run (Dec 19): these are the phrases that were dropped.
  @Test
  fun bareSpeciesAndBareNumberGoToTheRightField() {
    assertEquals(listOf("species" to "coyote brush"), sets("Coyote brush"))
    assertEquals(
      listOf("cover" to "40", "height" to "2.5", "count" to "3", "condition" to "healthy", "flowering" to "yes"),
      sets("40 height 2.5 count 3 condition healthy flowering yes"),
    )
    // The next free number field after cover is height.
    assertEquals(listOf("height" to "7"), VoiceParser.parse("seven", ParseContext(setOf("cover")))
      .filterIsInstance<VoiceEvent.SetField>().map { it.field.key to it.value })
  }

  @Test
  fun pluralsAndNearMissesOfFieldNamesStillParse() {
    assertEquals(
      listOf("species" to "black sage", "cover" to "90", "height" to "10.3", "count" to "245", "condition" to "stressed", "flowering" to "no"),
      sets("Species Black Sage cover 90 height 10.3 count 245 conditions stressed flowering no"),
    )
    assertEquals(listOf("height" to "3"), sets("hight three"))
  }

  @Test
  fun aBadTokenDoesNotSwallowTheNextField() {
    assertEquals(listOf("count" to "245", "condition" to "stressed"), sets("count 245 stressed"))
    assertEquals(listOf("count" to "7", "condition" to "dead"), sets("count 7 blah condition dead"))
  }

  @Test
  fun notesAndRereadAreCommands() {
    assertEquals(listOf<VoiceEvent>(VoiceEvent.Repeat), VoiceParser.parse("reread"))
    assertEquals(listOf<VoiceEvent>(VoiceEvent.Repeat), VoiceParser.parse("read it back"))
    assertEquals(VoiceEvent.Note(""), VoiceParser.parse("notes").single())
    assertTrue(VoiceParser.parse("for").single() is VoiceEvent.Unrecognized)
  }
}
