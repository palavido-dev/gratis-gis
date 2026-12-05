// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class EditDiffTest {
  private fun obj(text: String) = Json.parseToJsonElement(text).jsonObject
  private val questions = setOf("name", "depth", "kind", "notes", "photo")
  private fun diff(original: String, submitted: String) =
    EditDiff.changed(obj(original), obj(submitted), { it in questions }, { it == "photo" })

  @Test
  fun aClearedTextAnswerIsSentAsNull() {
    val d = diff("""{"name":"Pool A","depth":3}""", """{"depth":3}""")
    assertEquals(mapOf("name" to JsonNull), d.toMap())
  }

  @Test
  fun aClearedNumberAndTheLastChoiceAreSentAsNull() {
    val d = diff("""{"depth":3,"kind":["a"]}""", """{}""")
    assertEquals(setOf("depth", "kind"), d.keys)
    assertTrue(d.values.all { it == JsonNull })
  }

  @Test
  fun aQuestionThatBecameHiddenIsSentAsNull() {
    // Pruned from the submitted answers: the old server value must not stay.
    val d = diff("""{"name":"Pool A","notes":"seen"}""", """{"name":"Pool A"}""")
    assertEquals(mapOf("notes" to JsonNull), d.toMap())
  }

  @Test
  fun changedAndUnchangedAnswersBehaveAsBefore() {
    val d = diff("""{"name":"Pool A","depth":3}""", """{"name":"Pool B","depth":3}""")
    assertEquals(mapOf("name" to JsonPrimitive("Pool B")), d.toMap())
  }

  @Test
  fun columnsTheFormDoesNotShowAndServiceColumnsAreLeftAlone() {
    val d = diff("""{"name":"x","legacy_col":"keep","_created_at":"t"}""", """{"name":"x"}""")
    assertTrue(d.isEmpty())
  }

  @Test
  fun filesAndAlreadyEmptyValuesAreNotNulled() {
    val d = diff("""{"photo":[{"name":"a"}],"notes":null}""", """{}""")
    assertTrue(d.isEmpty())
  }
}
