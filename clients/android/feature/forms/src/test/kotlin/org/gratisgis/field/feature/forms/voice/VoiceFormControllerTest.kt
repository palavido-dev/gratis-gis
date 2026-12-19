// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceFormControllerTest {
  private val schema = """
    {"title":"Transect","questions":[
      {"id":"species","type":"select-one","label":"Species","choices":[
        {"value":"cobr","label":"Coyote brush"},{"value":"blsa","label":"Black sage"}]},
      {"id":"cover","type":"number","label":"Cover","min":0,"max":100},
      {"id":"height","type":"number","label":"Height","min":0,"max":30},
      {"id":"flowering","type":"boolean","label":"Flowering"}
    ]}
  """.trimIndent()

  private val vocab = VoiceVocabulary.from(FormModelParser.parse(Json.parseToJsonElement(schema).jsonObject))
  private fun controller() = VoiceFormController(vocab)
  private fun snap(vararg pairs: Pair<String, Any>) = FormSnapshot(
    response = JsonObject(pairs.associate { (k, v) -> k to (if (v is Number) JsonPrimitive(v) else JsonPrimitive(v.toString())) }),
  )

  @Test
  fun anAnswerIsWrittenAndReadBackWithItsFieldName() {
    val r = controller().handle("cover forty", snap(), ParseContext()).single()
    assertEquals(listOf(AnswerWrite("cover", JsonPrimitive(40L), null)), r.writes)
    assertEquals(Cue.ANSWER, r.cue)
    assertEquals("Cover, 40", r.speak)
  }

  @Test
  fun aGuessedAnswerIsReadBackWithTheFieldNameAndMarkedForChecking() {
    val r = controller().handle("five", snap(), ParseContext()).single()
    assertEquals("Cover, 5", r.speak)
    assertEquals(Cue.ANSWER_CHECK, r.cue)
    assertTrue(r.line, r.line.contains("assumed Cover"))
  }

  @Test
  fun undoPutsBackWhatWasThereBefore() {
    val c = controller()
    c.handle("cover forty", snap("cover" to 10), ParseContext())
    val u = c.handle("undo", snap("cover" to 40), ParseContext()).single()
    assertEquals(listOf(AnswerWrite("cover", JsonPrimitive(10), JsonPrimitive(40L))), u.writes)
    assertEquals(Cue.UNDO, u.cue)
    val again = c.handle("undo", snap(), ParseContext()).single()
    assertEquals(Cue.REJECTED, again.cue)
    assertTrue(again.writes.isEmpty())
  }

  @Test
  fun undoOfAFirstAnswerClearsIt() {
    val c = controller()
    c.handle("cover forty", snap(), ParseContext())
    val u = c.handle("undo", snap("cover" to 40), ParseContext()).single()
    assertNull(u.writes.single().value)
  }

  @Test
  fun sayingAFieldTwiceInOnePhraseUndoesBackToWhatWasReallyThere() {
    val c = controller()
    c.handle("cover forty cover fifty", snap("cover" to 10), ParseContext())
    c.handle("undo", snap("cover" to 50), ParseContext())
    val second = c.handle("undo", snap("cover" to 40), ParseContext()).single()
    assertEquals(JsonPrimitive(10), second.writes.single().value)
  }

  @Test
  fun readBackUsesTheListLabelNotTheStoredCode() {
    val c = controller()
    c.handle("species coyote brush cover forty", snap(), ParseContext())
    val r = c.handle("reread", snap(), ParseContext()).single()
    assertEquals("Species, Coyote brush. Cover, 40", r.speak)
  }

  @Test
  fun doneSaysSoAndPauseIgnoresEverythingUntilResume() {
    val c = controller()
    assertTrue(c.handle("done", snap(), ParseContext()).single().done)
    c.handle("pause", snap(), ParseContext())
    assertTrue(c.paused)
    assertTrue(c.handle("cover forty", snap(), ParseContext()).isEmpty())
    assertEquals(Cue.RESUMED, c.handle("resume", snap(), ParseContext()).single().cue)
    assertEquals(1, c.handle("cover forty", snap(), ParseContext()).size)
  }

  @Test
  fun aRejectionIsSpokenWithWhatWasNotUnderstood() {
    val r = controller().handle("cover forty forty", snap(), ParseContext()).single()
    assertEquals(Cue.REJECTED, r.cue)
    assertTrue(r.writes.isEmpty())
    val spoken = r.speak!!
    assertTrue(spoken, spoken.startsWith("not understood, cover forty forty"))
    assertTrue(spoken, spoken.endsWith("say it again"))
  }

  @Test
  fun theUsableGuessWinsOverAnUnusableFirstOne() {
    val c = controller()
    assertEquals("cover forty", c.choose(listOf("cover for tea", "cover forty"), ParseContext()))
    assertEquals("blah", c.choose(listOf("blah", "bleh"), ParseContext()))
    assertFalse(c.choose(emptyList(), ParseContext()).isNotEmpty())
  }
}
