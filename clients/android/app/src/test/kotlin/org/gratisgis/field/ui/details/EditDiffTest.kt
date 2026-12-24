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

  @Test
  fun anAnswerAlreadyHiddenWhenTheFormOpenedIsNotNulled() {
    fun st(id: String, visible: Boolean) = org.gratisgis.field.feature.forms.QuestionState(id, id, visible, false, false)
    val isAnswer = EditDiff.nullable({ it in questions }, mapOf("name" to st("name", true), "notes" to st("notes", false)))
    // notes was hidden at open and is pruned on submit: leave the server value alone.
    val hiddenAtOpen = EditDiff.changed(obj("""{"name":"a","notes":"old"}"""), obj("""{"name":"a"}"""), isAnswer)
    assertTrue(hiddenAtOpen.isEmpty())
    // name was visible and is now gone: that is a clear.
    val cleared = EditDiff.changed(obj("""{"name":"a","notes":"old"}"""), obj("""{}"""), isAnswer)
    assertEquals(setOf("name"), cleared.keys)
  }

  @Test
  fun aWaitingFileKeptAsItWasIsNoChange() {
    val d = EditDiff.changed(
      obj("""{"visits":[{"note":"a","photo":[{"pendingFile":"f1"}]}]}"""), obj("""{"visits":[{"note":"a","photo":[{"pendingFile":"f1"}]}]}"""),
      isAnswer = { it == "visits" },
    )
    assertTrue(d.isEmpty())
  }

  @Test
  fun aFileAddedToAnEntryChangesItsGroupWhenNoOtherAnswerDid() {
    val d = EditDiff.changed(
      obj("""{"visits":[{"note":"a"}]}"""), obj("""{"visits":[{"note":"a","photo":[{"pendingFile":"f2"}]}]}"""),
      isAnswer = { it == "visits" },
    )
    assertEquals(setOf("visits"), d.keys)
  }

  @Test
  fun aFileTakenOffAnEntryChangesItsGroup() {
    val d = EditDiff.changed(
      obj("""{"visits":[{"note":"a","photo":[{"pendingFile":"f1"}]}]}"""), obj("""{"visits":[{"note":"a"}]}"""),
      isAnswer = { it == "visits" },
    )
    assertEquals(setOf("visits"), d.keys)
  }
}
