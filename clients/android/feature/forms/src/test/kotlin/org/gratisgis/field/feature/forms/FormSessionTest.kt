// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The session only relays: these tests use a scripted engine and check
 * that what comes back is what the engine said, never anything the
 * session worked out.
 */
class FormSessionTest {

  private class FakeEngine : FormEngine {
    val seenSchemas = mutableListOf<JsonObject>()
    var visible = true
    var issues: List<ValidationIssue> = emptyList()
    var prune: ((JsonObject) -> JsonObject) = { it }
    var calc: ((JsonObject) -> JsonObject) = { it }

    override suspend fun state(form: JsonObject, response: JsonObject): List<QuestionState> {
      seenSchemas += form
      return listOf(QuestionState("a", "a", visible, required = true, readOnly = false))
    }
    override suspend fun applyCalculations(form: JsonObject, response: JsonObject) = calc(response)
    override suspend fun validate(form: JsonObject, response: JsonObject) = issues
    override suspend fun pruneHidden(form: JsonObject, response: JsonObject) = prune(response)
  }

  private val schema = Json.parseToJsonElement(
    """{"title":"T","geometryQuestionId":"loc","questions":[
      {"id":"loc","type":"geopoint","label":"Where","required":true},
      {"id":"a","type":"text","label":"A"},
      {"id":"p","type":"photo","label":"P"}
    ]}""",
  ).jsonObject

  @Test
  fun theEngineNeverSeesTheLocationQuestion() = runTest {
    val e = FakeEngine()
    val s = FormSession(schema, e)
    s.open(JsonObject(emptyMap()))
    assertFalse(e.seenSchemas.single().toString().contains("\"loc\",\"type\""))
  }

  @Test
  fun anAnswerIsStoredThenCalculatedThenStateIsReread() = runTest {
    val e = FakeEngine()
    e.calc = { r -> JsonObject(r + ("sum" to JsonPrimitive(99))) }
    val s = FormSession(schema, e)
    val snap = s.set(s.open(JsonObject(emptyMap())), "a", JsonPrimitive("x"), "x")
    assertEquals(JsonPrimitive("x"), snap.response["a"])
    assertEquals(JsonPrimitive(99), snap.response["sum"])
    assertTrue(snap.states.getValue("a").required)
    assertEquals("x", snap.raw["a"])
  }

  @Test
  fun clearingAnAnswerRemovesTheKey() = runTest {
    val s = FormSession(schema, FakeEngine())
    val set = s.set(s.open(JsonObject(emptyMap())), "a", JsonPrimitive("x"), "x")
    val cleared = s.set(set, "a", null, "")
    assertFalse("a" in cleared.response)
  }

  @Test
  fun invalidSubmitShowsTheEnginesMessagesAndKeepsThemFresh() = runTest {
    val e = FakeEngine()
    e.issues = listOf(ValidationIssue("a", "Required."), ValidationIssue("a", "Too short."))
    val s = FormSession(schema, e)
    val out = s.submit(s.open(JsonObject(emptyMap())))
    out as SubmitOutcome.Invalid
    assertEquals("Required. Too short.", out.snapshot.errors["a"])
    assertTrue(out.snapshot.submitAttempted)
    // After the first attempt, edits re-validate.
    e.issues = emptyList()
    val after = s.set(out.snapshot, "a", JsonPrimitive("ok"), "ok")
    assertTrue(after.errors.isEmpty())
  }

  @Test
  fun validSubmitReturnsWhatPruneHiddenReturnsMinusPhotos() = runTest {
    val e = FakeEngine()
    e.prune = { r -> JsonObject(r - "hiddenAnswer") }
    val s = FormSession(schema, e)
    var snap = s.open(JsonObject(emptyMap()))
    snap = s.set(snap, "a", JsonPrimitive("x"), "x")
    snap = s.set(snap, "hiddenAnswer", JsonPrimitive("gone"), "gone")
    snap = s.set(snap, "p", AnswerCodec.fromBlobIds(listOf("b1", "b2")))
    val out = s.submit(snap) as SubmitOutcome.Valid
    assertEquals(buildJsonObject { put("a", "x") }, out.properties)
    assertEquals(mapOf("p" to listOf("b1", "b2")), out.photos)
  }
}
