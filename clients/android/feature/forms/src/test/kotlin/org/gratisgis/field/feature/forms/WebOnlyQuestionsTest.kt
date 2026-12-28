// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.feature.forms.model.FormModelParser
import org.gratisgis.field.feature.forms.model.QuestionKind
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class WebOnlyQuestionsTest {
  private val model = FormModelParser.parse(
    Json.parseToJsonElement(
      """{"title":"T","questions":[
        {"id":"a","type":"text","label":"A"},
        {"id":"v","type":"matrix-multi","label":"Clip"},
        {"id":"m","type":"matrix-dropdown","label":"Grid"},
        {"id":"t","type":"route","label":"Route walked"},
        {"id":"h","type":"matrix-multi","label":"Hidden clip"}
      ]}""",
    ).jsonObject,
  )

  private fun state(id: String, required: Boolean, visible: Boolean = true) =
    id to QuestionState(path = id, id = id, visible = visible, required = required, readOnly = false)

  @Test
  fun aRequiredWebOnlyQuestionBlocksTheFormAndIsNamed() {
    val snap = FormSnapshot(states = mapOf(state("v", true), state("m", false), state("t", true), state("h", true, visible = false)))
    val entries = WebOnlyQuestions.of(model, snap)
    assertEquals(listOf("Clip"), WebOnlyQuestions.blocking(entries))
  }

  @Test
  fun aRequiredPathIsNotAWebRowNowThatThePhoneCanDrawOne() {
    val withPath = FormModelParser.parse(
      Json.parseToJsonElement(
        """{"title":"T","questions":[
          {"id":"w","type":"geotrace","label":"Path walked"},
          {"id":"t","type":"route","label":"Route walked"}
        ]}""",
      ).jsonObject,
    )
    val snap = FormSnapshot(states = mapOf(state("w", true), state("t", true)))
    // The path has its own control; only the route (which no runtime can answer yet) is listed, and it never blocks.
    assertEquals(emptyList<String>(), WebOnlyQuestions.blocking(WebOnlyQuestions.of(withPath, snap)))
    assertEquals(listOf("Route walked"), WebOnlyQuestions.leftBlank(WebOnlyQuestions.of(withPath, snap)))
  }

  @Test
  fun anOptionalOneAndAnUncapturableRequiredOneAreLeftBlankNotBlocking() {
    val snap = FormSnapshot(states = mapOf(state("v", true), state("m", false), state("t", true), state("h", true, visible = false)))
    assertEquals(listOf("Grid", "Route walked"), WebOnlyQuestions.leftBlank(WebOnlyQuestions.of(model, snap)))
  }

  @Test
  fun aHiddenQuestionIsNotListed() {
    val snap = FormSnapshot(states = mapOf(state("v", false, visible = false), state("m", false, visible = false), state("t", false, visible = false), state("h", true, visible = false)))
    assertTrue(WebOnlyQuestions.of(model, snap).isEmpty())
  }

  @Test
  fun aQuestionThatAlreadyHoldsAnAnswerIsNotListed() {
    val response = Json.parseToJsonElement("""{"v":"kept"}""").jsonObject
    val snap = FormSnapshot(response = response, states = mapOf(state("v", true)))
    assertTrue(WebOnlyQuestions.blocking(WebOnlyQuestions.of(model, snap)).isEmpty())
  }

  @Test
  fun aRequiredChoiceQuestionWithNoListOnThePhoneWaitsForTheListAndAnOptionalOneDoesNot() {
    val withLists = FormModelParser.parse(
      Json.parseToJsonElement(
        """{"title":"T","questions":[
          {"id":"s","type":"select-one","label":"Soil","pickListId":"p1","choices":[]},
          {"id":"o","type":"select-many","label":"Notes","pickListId":"p2","choices":[]},
          {"id":"v","type":"matrix-multi","label":"Clip"}
        ]}""",
      ).jsonObject,
    )
    val snap = FormSnapshot(states = mapOf(state("s", true), state("o", false), state("v", true)))
    val entries = WebOnlyQuestions.of(withLists, snap)
    assertEquals(listOf("Soil"), WebOnlyQuestions.waitingForList(entries))
    assertEquals("only the list the required question waits for", setOf("p1"), WebOnlyQuestions.listsWaitedFor(entries))
    assertEquals(listOf("Soil", "Clip"), WebOnlyQuestions.blocking(entries))
  }

  @Test
  fun aRankingWhoseListIsNotOnThePhoneIsAWebRowThatWaitsForTheListAndKeepsItsSavedAnswer() {
    val m = FormModelParser.parse(
      Json.parseToJsonElement(
        """{"title":"T","questions":[{"id":"r","type":"ranking","label":"Priorities","pickListId":"p1","choices":[]}]}""",
      ).jsonObject,
    )
    assertEquals("never drawn as a ranking with no choices, so no saved value can look removed", QuestionKind.UNSUPPORTED, m.questions.single().kind)
    val entries = WebOnlyQuestions.of(m, FormSnapshot(states = mapOf(state("r", true))))
    assertEquals(listOf("Priorities"), WebOnlyQuestions.waitingForList(entries))
    assertEquals(setOf("p1"), WebOnlyQuestions.listsWaitedFor(entries))
    // A saved answer is still in the response and the question is not listed.
    val saved = Json.parseToJsonElement("""{"r":["a","b"]}""").jsonObject
    assertTrue(WebOnlyQuestions.of(m, FormSnapshot(response = saved, states = mapOf(state("r", true)))).isEmpty())
  }
}
