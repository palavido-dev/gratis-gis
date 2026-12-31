// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import java.io.File
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The cases in tools/voice-cases/voice-cases.json, which the web copy of the voice rules (the printable voice
 * card) and the iPhone tests run too. A case that fails here and not on the web means the copies drifted.
 */
class SharedVoiceCasesTest {
  private val root: JsonObject = run {
    var dir: File? = File(System.getProperty("user.dir")).absoluteFile
    var found: File? = null
    while (dir != null && found == null) {
      val f = File(dir, "tools/voice-cases/voice-cases.json")
      if (f.isFile) found = f
      dir = dir.parentFile
    }
    assertNotNull("tools/voice-cases/voice-cases.json not found above ${System.getProperty("user.dir")}", found)
    Json.parseToJsonElement(found!!.readText()).jsonObject
  }

  private val parser = VoiceParser(VoiceVocabulary.from(FormModelParser.parse(root.getValue("form").jsonObject)))

  private fun strings(a: JsonArray?): List<String> = a?.map { it.jsonPrimitive.content } ?: emptyList()

  private fun type(c: VoiceCommand): String = when (c) {
    VoiceCommand.NewPoint -> "newPoint"
    is VoiceCommand.Answer -> "answer"
    VoiceCommand.Undo -> "undo"
    VoiceCommand.Repeat -> "repeat"
    VoiceCommand.Done -> "done"
    VoiceCommand.Pause -> "pause"
    VoiceCommand.Resume -> "resume"
    is VoiceCommand.Note -> "note"
    is VoiceCommand.Unrecognized -> "unrecognized"
  }

  @Test
  fun offersTheSameQuestionsAsTheSharedList() {
    val vocab = VoiceVocabulary.from(FormModelParser.parse(root.getValue("form").jsonObject))
    assertEquals(strings(root["vocabulary"]?.jsonArray), vocab.fields.map { it.id })
  }

  @Test
  fun smallFormsOfferTheQuestionsTheSharedListSays() {
    for (v in root.getValue("vocabularies").jsonArray) {
      val o = v.jsonObject
      val form = JsonObject(mapOf("title" to JsonPrimitive("Cases"), "questions" to o.getValue("questions")))
      val offered = VoiceVocabulary.from(FormModelParser.parse(form)).fields.map { it.id }
      assertEquals(o.getValue("name").jsonPrimitive.content, strings(o["offered"]?.jsonArray), offered)
    }
  }

  @Test
  fun numbersAreParsedAsTheSharedListSays() {
    for (n in root.getValue("numbers").jsonArray) {
      val o = n.jsonObject
      val words = strings(o["words"]?.jsonArray)
      val want = o.getValue("value")
      val got = SpokenNumbers.parse(words)
      if (want is JsonNull) assertNull("number: $words", got)
      else assertEquals("number: $words", want.jsonPrimitive.doubleOrNull!!, got ?: Double.NaN, 0.0)
    }
  }

  @Test
  fun everySharedCaseGivesTheSameResult() {
    for (case in root.getValue("cases").jsonArray) {
      val c = case.jsonObject
      val name = c.getValue("name").jsonPrimitive.content
      val say = c.getValue("say").jsonPrimitive.content
      val filled = strings(c["filled"]?.jsonArray).toSet()
      val out = parser.parse(say, ParseContext(filled))
      val label = "$name ($say)"
      c["answers"]?.let { want ->
        val got = out.filterIsInstance<VoiceCommand.Answer>().map { "${it.field.id}=${(it.value as JsonPrimitive).content}" }
        assertEquals(label, strings(want.jsonArray), got)
      }
      c["types"]?.let { want -> assertEquals(label, strings(want.jsonArray), out.map(::type)) }
      c["noteText"]?.let { want ->
        assertEquals(label, want.jsonPrimitive.content, out.filterIsInstance<VoiceCommand.Note>().single().text)
      }
      if (c["rejected"]?.jsonPrimitive?.booleanOrNull == true) {
        assertTrue(label, out.none { it is VoiceCommand.Answer })
        assertTrue(label, out.any { it is VoiceCommand.Unrecognized })
        c["reasonStartsWith"]?.let { want ->
          val reason = out.filterIsInstance<VoiceCommand.Unrecognized>().first().reason
          assertTrue("$label: reason was \"$reason\"", reason.startsWith(want.jsonPrimitive.content))
        }
      }
      if (c["assumed"]?.jsonPrimitive?.booleanOrNull == true) {
        assertTrue(label, (out.first() as VoiceCommand.Answer).assumed)
      }
    }
  }
}
