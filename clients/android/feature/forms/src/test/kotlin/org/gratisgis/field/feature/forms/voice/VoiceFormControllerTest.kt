// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.coroutines.test.runTest
import org.gratisgis.field.feature.forms.FormEngine
import org.gratisgis.field.feature.forms.FormSession
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.feature.forms.QuestionState
import org.gratisgis.field.feature.forms.ValidationIssue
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
  fun aNamedExactAnswerIsABeepAndTheValueIsOnTheForm() {
    val r = controller().handle("cover forty", snap(), ParseContext()).single()
    assertEquals(listOf(AnswerWrite("cover", JsonPrimitive(40L), null)), r.writes)
    assertEquals(Cue.ANSWER, r.cue)
    assertNull(r.speak)
  }

  @Test
  fun aGuessedAnswerIsReadBackWithTheFieldNameAndMarkedForChecking() {
    val r = controller().handle("five", snap(), ParseContext()).single()
    assertEquals("Cover set to 5", r.speak)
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
    // The form holds a hand answer too: reread reads what is on the form, with the list label for a pick list.
    val r = c.handle("reread", snap("species" to "cobr", "cover" to 40, "height" to 3), ParseContext()).single()
    assertEquals("Species set to Coyote brush. Cover set to 40. Height set to 3", r.speak)
  }

  @Test
  fun doneSaysSoAndPauseIgnoresEverythingUntilResume() {
    val c = controller()
    val done = c.handle("done", snap(), ParseContext()).single()
    assertTrue(done.done)
    // Nothing is confirmed until the save has worked.
    assertNull(done.speak)
    assertEquals(Cue.NONE, done.cue)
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
    assertEquals(Chosen("cover forty", fallback = true), c.choose(listOf("cover for tea", "cover forty"), ParseContext()))
    assertEquals(Chosen("cover forty", fallback = false), c.choose(listOf("cover forty", "cover fifty"), ParseContext()))
    assertEquals(Chosen("blah", fallback = false), c.choose(listOf("blah", "bleh"), ParseContext()))
    assertFalse(c.choose(emptyList(), ParseContext()).text.isNotEmpty())
  }

  @Test
  fun anAnswerFromALowerRecognizerGuessIsReadAloudForChecking() {
    val r = controller().handle("cover forty", snap(), ParseContext(), fallback = true).single()
    assertEquals(Cue.ANSWER_CHECK, r.cue)
    assertEquals("Cover set to 40", r.speak)
  }

  @Test
  fun undoDoesNotOverwriteAHandCorrection() {
    val c = controller()
    c.handle("cover forty", snap(cover = 10), ParseContext())
    // The person changed it to 45 by hand; "undo" must not put back 10.
    val u = c.handle("undo", snap(cover = 45), ParseContext()).single()
    assertTrue(u.writes.isEmpty())
    assertEquals(Cue.REJECTED, u.cue)
    assertTrue(u.speak!!, u.speak!!.contains("changed by hand"))
  }

  @Test
  fun nothingThePhoneSaysIsEverWrittenAsAnAnswerWhenHeardAgain() {
    val c = controller()
    val said = mutableListOf<String>()
    val inputs = listOf(
      "cover forty" to snap(), "five" to snap(), "cover forty forty" to snap(), "species purple" to snap(), "undo" to snap(),
      "reread" to snap("species" to "cobr", "cover" to 40, "flowering" to "true"), "done" to snap(), "point" to snap(),
      "note hello" to snap(),
    )
    for ((text, s) in inputs) c.handle(text, s, ParseContext()).forEach { r -> r.speak?.let(said::add) }
    c.handle("undo", snap(), ParseContext()).forEach { r -> r.speak?.let(said::add) }
    assertTrue(said.isNotEmpty())
    for (sentence in said) {
      val echoed = VoiceFormController(vocab).handle(sentence, snap(), ParseContext())
      assertTrue(sentence, echoed.all { it.writes.isEmpty() })
    }
  }

  private fun snap(cover: Int) = snap("cover" to cover)

  @Test
  fun everyRefusedSaveIsSpokenWithTheFieldNameAndNeverHeardAsAnAnswer() {
    val model = FormModelParser.parse(Json.parseToJsonElement(schema).jsonObject)
    val errors = mapOf("species" to "required")
    // The same refusal twice gives the same sentence both times: the caller speaks each one.
    val first = VoiceFormController.notSaved(model, errors, null)
    val second = VoiceFormController.notSaved(model, errors, null)
    assertEquals("not saved, Species, required", first)
    assertEquals(first, second)
    assertEquals("not saved, location is required", VoiceFormController.notSaved(model, emptyMap(), "location is required"))
    assertEquals("not saved, check the form", VoiceFormController.notSaved(model, emptyMap(), null))
    for (t in listOf(first, "not saved, location is required", "not saved, check the form")) {
      assertTrue(t, VoiceFormController(vocab).handle(t, snap(), ParseContext()).all { it.writes.isEmpty() })
    }
  }

  @Test
  fun pointOnAFormIsForTheMapUnlessASessionIsOn() {
    val alone = controller().handle("point", snap(), ParseContext()).single()
    assertEquals(Cue.REJECTED, alone.cue)
    assertFalse(alone.next)

    val session = VoiceFormController(vocab, pointStartsNext = true)
    val r = session.handle("cover forty point height three", snap(), ParseContext())
    // The answer before "point" is kept, "point" closes this record, and what follows belongs to the next one.
    assertEquals(listOf("cover"), r.flatMap { it.writes }.map { it.path })
    val last = r.last()
    assertTrue(last.done)
    assertTrue(last.next)
    assertEquals(2, r.size)
    // What follows "point" is handed on, to be said to the next record.
    assertEquals("height three", last.carry)

    // Said to the next record's own controller, it lands there.
    val carried = VoiceFormController(vocab, pointStartsNext = true).handle(last.carry!!, snap(), ParseContext())
    assertEquals(listOf("height"), carried.flatMap { it.writes }.map { it.path })

    // "Point" alone carries nothing.
    assertNull(session.handle("point", snap(), ParseContext()).single().carry)
  }

  /** The form's own defaults, as the engine fills them when a new record opens: a value only where none is set. */
  private class DefaultingEngine : FormEngine {
    override suspend fun state(form: JsonObject, response: JsonObject) =
      listOf("species", "cover", "height", "flowering").map { QuestionState(it, it, visible = true, required = false, readOnly = false) }
    override suspend fun applyCalculations(form: JsonObject, response: JsonObject): JsonObject =
      if (response["height"] == null) JsonObject(response + ("height" to JsonPrimitive(2L))) else response
    override suspend fun validate(form: JsonObject, response: JsonObject): List<ValidationIssue> = emptyList()
    override suspend fun pruneHidden(form: JsonObject, response: JsonObject) = response
  }

  @Test
  fun wordsCarriedFromTheLastPointSurviveTheNewFormsDefaults() = runTest {
    val model = Json.parseToJsonElement(schema).jsonObject
    val session = FormSession(model, DefaultingEngine())
    // The new record opens with its defaults (height is 2) ...
    var snap = session.open(JsonObject(emptyMap()))
    assertEquals(JsonPrimitive(2L), snap.response["height"])
    // ... and then what was said after "point" is replayed into it, as the form's handler does.
    val results = VoiceFormController(vocab, pointStartsNext = true).handle("height three cover forty", snap, ParseContext())
    for (w in results.flatMap { it.writes }) snap = session.set(snap, w.path, w.value, null)
    assertEquals(JsonPrimitive(3L), snap.response["height"])
    assertEquals(JsonPrimitive(40L), snap.response["cover"])
  }
}
