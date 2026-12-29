// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms

import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.gratisgis.field.feature.forms.model.AnswerCodec
import org.gratisgis.field.core.engine.PendingFiles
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
    val validated = mutableListOf<JsonObject>()

    override suspend fun state(form: JsonObject, response: JsonObject): List<QuestionState> {
      seenSchemas += form
      return listOf(QuestionState("a", "a", visible, required = true, readOnly = false))
    }
    override suspend fun applyCalculations(form: JsonObject, response: JsonObject) = calc(response)
    override suspend fun validate(form: JsonObject, response: JsonObject): List<ValidationIssue> {
      validated += response
      return issues
    }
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
  fun aRecordPlacedByTheFormKeepsTheLocationQuestion() = runTest {
    val e = FakeEngine()
    val s = FormSession(schema, e, keepGeometryQuestion = true)
    s.open(JsonObject(emptyMap()))
    assertTrue(e.seenSchemas.single().toString().contains("\"loc\",\"type\""))
    assertTrue(s.model.find("loc") != null)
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
    assertEquals(mapOf("p" to listOf("b1", "b2")), out.blobs)
  }

  private val repeatSchema = Json.parseToJsonElement(
    """{"title":"T","questions":[
      {"id":"visits","type":"group","label":"Visits","repeat":{"min":0},"children":[
        {"id":"note","type":"text","label":"Note"}]},
      {"id":"sig","type":"signature","label":"Sig"},
      {"id":"clip","type":"audio","label":"Clip"},
      {"id":"doc","type":"file","label":"Doc"},
      {"id":"p","type":"photo","label":"P"}
    ]}""",
  ).jsonObject

  @Test
  fun entriesAreAddedAnsweredAndRemovedByPath() = runTest {
    val s = FormSession(repeatSchema, FakeEngine())
    var snap = s.open(JsonObject(emptyMap()))
    snap = s.addEntry(snap, "visits")
    snap = s.addEntry(snap, "visits")
    snap = s.set(snap, "visits[0].note", JsonPrimitive("one"), "one")
    snap = s.set(snap, "visits[1].note", JsonPrimitive("two"), "two")
    assertEquals(
      Json.parseToJsonElement("""{"visits":[{"note":"one"},{"note":"two"}]}""").jsonObject,
      snap.response,
    )
    snap = s.removeEntry(snap, "visits", 0)
    assertEquals(Json.parseToJsonElement("""{"visits":[{"note":"two"}]}""").jsonObject, snap.response)
    // Text typed into the entries is dropped with the shift: its paths now name other answers.
    assertTrue(snap.raw.isEmpty())
  }

  @Test
  fun everyFileKindIsABlobQuestionAndGoesApartOnSubmit() = runTest {
    val s = FormSession(repeatSchema, FakeEngine())
    assertEquals(listOf("sig", "clip", "doc", "p"), s.blobIds)
    var snap = s.open(JsonObject(emptyMap()))
    snap = s.set(snap, "sig", AnswerCodec.fromBlobIds(listOf("s1")))
    snap = s.set(snap, "doc", AnswerCodec.fromBlobIds(listOf("d1", "d2")))
    val out = s.submit(snap) as SubmitOutcome.Valid
    assertEquals(mapOf("sig" to listOf("s1"), "doc" to listOf("d1", "d2")), out.blobs)
    assertTrue(out.properties.isEmpty())
  }

  @Test
  fun theEngineChecksSignatureAudioAndFileAnswersAsAttachmentObjects() = runTest {
    val seen = mutableListOf<JsonObject>()
    val e = object : FormEngine {
      override suspend fun state(form: JsonObject, response: JsonObject) = emptyList<QuestionState>()
      override suspend fun applyCalculations(form: JsonObject, response: JsonObject) = response
      override suspend fun validate(form: JsonObject, response: JsonObject): List<ValidationIssue> {
        seen += response
        return emptyList()
      }
      override suspend fun pruneHidden(form: JsonObject, response: JsonObject) = response
    }
    val s = FormSession(repeatSchema, e)
    var snap = s.open(JsonObject(emptyMap()))
    snap = s.set(snap, "sig", AnswerCodec.fromBlobIds(listOf("s1")))
    snap = s.set(snap, "p", AnswerCodec.fromBlobIds(listOf("p1")))
    s.submit(snap)
    val sig = seen.single()["sig"] as kotlinx.serialization.json.JsonArray
    val att = sig.single().jsonObject
    assertEquals("/api/portal/storage/pending/s1", (att["url"] as JsonPrimitive).content)
    assertEquals("application/octet-stream", (att["mimeType"] as JsonPrimitive).content)
    // A photo answer stays a list of ids, as the engine has always read it.
    assertEquals(AnswerCodec.fromBlobIds(listOf("p1")), seen.single()["p"])
  }

  @Test
  fun theEngineViewIsNeverSaved() = runTest {
    val s = FormSession(repeatSchema, FakeEngine())
    var snap = s.open(JsonObject(emptyMap()))
    snap = s.set(snap, "sig", AnswerCodec.fromBlobIds(listOf("s1")))
    assertEquals(AnswerCodec.fromBlobIds(listOf("s1")), snap.response["sig"])
  }

  @Test
  fun theEngineIsShownTheRealSizeAndTypeOfEachAttachedFile() = runTest {
    val fileSchema = Json.parseToJsonElement(
      """{"title":"T","questions":[{"id":"doc","type":"file","label":"Doc","maxBytes":1000}]}""",
    ).jsonObject
    val e = FakeEngine()
    val s = FormSession(fileSchema, e)
    s.blobFacts = mapOf("blob-1" to BlobFacts("notes.pdf", "application/pdf", 5000))
    val snap = s.open(JsonObject(emptyMap()))
    val withFile = s.set(snap, "doc", kotlinx.serialization.json.JsonArray(listOf(JsonPrimitive("blob-1"))), null)
    s.submit(withFile)
    val seen = (e.validated.last()["doc"] as kotlinx.serialization.json.JsonArray).single() as JsonObject
    assertEquals(JsonPrimitive(5000L), seen["sizeBytes"])
    assertEquals(JsonPrimitive("application/pdf"), seen["mimeType"])
    assertEquals(JsonPrimitive("notes.pdf"), seen["name"])
  }

  @Test
  fun aSignatureStoredAsOneBareStringStillCountsAsAnAnswer() = runTest {
    val e = FakeEngine()
    val s = FormSession(repeatSchema, e)
    var snap = s.open(JsonObject(emptyMap()))
    snap = s.set(snap, "sig", JsonPrimitive("legacy-signature"), null)
    s.submit(snap)
    val seen = e.validated.last()["sig"] as kotlinx.serialization.json.JsonArray
    assertEquals(1, seen.size)
  }

  private val entryFilesSchema = Json.parseToJsonElement(
    """{"title":"T","questions":[
      {"id":"visits","type":"group","label":"Visits","repeat":{"min":0},"children":[
        {"id":"note","type":"text","label":"Note"},
        {"id":"photo","type":"photo","label":"Photo"}]},
      {"id":"p","type":"photo","label":"P"}
    ]}""",
  ).jsonObject

  @Test
  fun theFilesOfARemovedEntryAreNamedForDeleting() = runTest {
    val s = FormSession(entryFilesSchema, FakeEngine())
    var snap = s.open(JsonObject(emptyMap()))
    snap = s.addEntry(snap, "visits")
    snap = s.addEntry(snap, "visits")
    snap = s.set(snap, "visits[0].photo", AnswerCodec.fromBlobIds(listOf("a1", "a2")))
    snap = s.set(snap, "visits[1].photo", AnswerCodec.fromBlobIds(listOf("b1")))
    assertEquals(listOf("a1", "a2"), s.entryBlobIds(snap.response, "visits", 0))
    assertEquals(listOf("b1"), s.entryBlobIds(snap.response, "visits", 1))
  }

  @Test
  fun aFileOnThePhoneIsNamedByAPlaceholderWhereThePersonLeftItAndNoIdAnywhere() = runTest {
    val s = FormSession(entryFilesSchema, FakeEngine())
    var snap = s.open(JsonObject(emptyMap()))
    snap = s.addEntry(snap, "visits")
    snap = s.set(snap, "visits[0].note", JsonPrimitive("x"), "x")
    snap = s.set(snap, "visits[0].photo", AnswerCodec.fromBlobIds(listOf("b1")))
    snap = s.set(snap, "p", AnswerCodec.fromBlobIds(listOf("t1")))
    val out = s.submit(snap) as SubmitOutcome.Valid
    val entry = ((out.properties["visits"] as JsonArray)[0]) as JsonObject
    assertEquals("x", (entry["note"] as JsonPrimitive).content)
    assertEquals(JsonArray(listOf(PendingFiles.placeholder("b1"))), entry["photo"])
    assertFalse(out.properties.toString().contains("_eid"))
    assertFalse(out.properties.containsKey("p"))
    assertEquals(mapOf("visits[0].photo" to listOf("b1"), "p" to listOf("t1")), out.blobs)
  }

  @Test
  fun storedFilesStayAndTheNewOnesComeAfterThem() = runTest {
    val s = FormSession(entryFilesSchema, FakeEngine())
    val stored = Json.parseToJsonElement("""{"visits":[{"note":"a","photo":[{"name":"x.jpg","key":"k"}]}]}""").jsonObject
    var snap = s.open(stored)
    snap = s.set(snap, "visits[0].photo", JsonArray(listOf(Json.parseToJsonElement("""{"name":"x.jpg","key":"k"}"""), JsonPrimitive("n1"))), null)
    val out = s.submit(snap) as SubmitOutcome.Valid
    val photo = (((out.properties["visits"] as JsonArray)[0]) as JsonObject)["photo"] as JsonArray
    assertEquals(2, photo.size)
    assertEquals(PendingFiles.placeholder("n1"), photo[1])
  }

  @Test
  fun anOpenAndSaveWithNoChangeSendsTheAnswersAsTheyWere() = runTest {
    val s = FormSession(entryFilesSchema, FakeEngine())
    val stored = Json.parseToJsonElement("""{"visits":[{"note":"a"},{"note":"b"}]}""").jsonObject
    val out = s.submit(s.open(stored)) as SubmitOutcome.Valid
    assertEquals(stored, out.properties)
  }

  @Test
  fun aPlaceholderInAWaitingWriteOpensAsAFileOnThePhoneAndIsKeptWhenSavedAgain() = runTest {
    val s = FormSession(entryFilesSchema, FakeEngine())
    val waiting = Json.parseToJsonElement("""{"visits":[{"note":"a","photo":[{"pendingFile":"f1"}]}]}""").jsonObject
    val snap = s.open(waiting)
    assertEquals(listOf("f1"), s.entryBlobIds(snap.response, "visits", 0))
    val out = s.submit(snap) as SubmitOutcome.Valid
    assertEquals(waiting, out.properties)
  }

  @Test
  fun theEngineIsNeverShownAPlaceholderOrAnEntryId() = runTest {
    val e = FakeEngine()
    val s = FormSession(entryFilesSchema, e)
    val snap = s.open(Json.parseToJsonElement("""{"visits":[{"note":"a","photo":[{"pendingFile":"f1"}]}]}""").jsonObject)
    s.submit(snap)
    assertFalse(e.validated.joinToString().contains("pendingFile"))
  }

  @Test
  fun keepEntryFilesPutsBackFilesARulesPassDropped() = runTest {
    val s = FormSession(entryFilesSchema, FakeEngine())
    val from = Json.parseToJsonElement("""{"visits":[{"note":"a","photo":[{"pendingFile":"f1"}]}]}""").jsonObject
    val rebuilt = Json.parseToJsonElement("""{"visits":[{"note":"a"}]}""").jsonObject
    assertEquals(from, s.keepEntryFiles(from, rebuilt))
  }

  @Test
  fun aStoredValueMissingFromTheChoicesIsStillInTheAnswersAfterAnotherQuestionChanges() = runTest {
    val withChoices = Json.parseToJsonElement(
      """{"title":"T","questions":[
        {"id":"a","type":"select-one","label":"A","choices":[{"value":"x","label":"Ex"}]},
        {"id":"b","type":"text","label":"B"}
      ]}""",
    ).jsonObject
    val s = FormSession(withChoices, FakeEngine())
    val opened = s.open(buildJsonObject { put("a", "old") })
    val next = s.set(opened, "b", JsonPrimitive("changed"))
    assertEquals(JsonPrimitive("old"), next.response["a"])
  }

  private val shapeSchema = Json.parseToJsonElement(
    """{"title":"T","questions":[
      {"id":"area","type":"geoshape","label":"Area","required":true},
      {"id":"walk","type":"geotrace","label":"Walk"},
      {"id":"zone","type":"area-buffer","label":"Zone"}
    ]}""",
  ).jsonObject
  private fun polygon(vararg corners: Pair<Int, Int>) = Json.parseToJsonElement(
    """{"type":"Polygon","coordinates":[[""" + (corners.toList() + corners.first()).joinToString(",") { "[${it.first},${it.second}]" } + "]]}",
  )

  @Test
  fun anAreaBufferLeftAsItIsIsNotCheckedAgainEitherEvenThoughThePhoneCannotPlaceOne() = runTest {
    val s = FormSession(shapeSchema, FakeEngine())
    fun zone(meters: Int) = Json.parseToJsonElement("""{"input":{"type":"Point","coordinates":[1,2]},"distanceMeters":$meters}""")
    val issues = listOf(ValidationIssue("zone", "The buffer distance can be at most 500 meters."))
    s.stored = JsonObject(mapOf("zone" to zone(900)))
    assertEquals(emptyList<ValidationIssue>(), s.withoutUnchangedShapes(issues, JsonObject(mapOf("zone" to zone(900)))))
    assertEquals(issues, s.withoutUnchangedShapes(issues, JsonObject(mapOf("zone" to zone(800)))))
  }

  @Test
  fun aPickedFeatureLeftAsItIsIsNotCheckedAgainButAChangedOneIs() = runTest {
    val s = FormSession(
      Json.parseToJsonElement("""{"schemaVersion":1,"id":"p","title":"T","questions":[{"id":"asset","type":"pick-feature","label":"Asset","sourceItemId":"i"}]}""").jsonObject,
      FakeEngine(),
    )
    fun pick(id: Int) = Json.parseToJsonElement("""{"featureId":$id}""")
    val issues = listOf(ValidationIssue("asset", "Pick a feature on the map."))
    s.stored = JsonObject(mapOf("asset" to pick(7)))
    assertEquals(emptyList<ValidationIssue>(), s.withoutUnchangedShapes(issues, JsonObject(mapOf("asset" to pick(7)))))
    assertEquals(issues, s.withoutUnchangedShapes(issues, JsonObject(mapOf("asset" to pick(8)))))
  }

  @Test
  fun aPathOrAreaLeftAsItIsIsNotCheckedAgainButAChangedOneIs() = runTest {
    val s = FormSession(shapeSchema, FakeEngine())
    val bowTie = polygon(0 to 0, 1 to 1, 1 to 0, 0 to 1)
    val response = JsonObject(mapOf("area" to bowTie, "walk" to JsonPrimitive("x")))
    val issues = listOf(ValidationIssue("area", "The outline crosses itself."), ValidationIssue("walk", "other"))
    // A new record has nothing stored: every message stays.
    assertEquals(issues, s.withoutUnchangedShapes(issues, response))
    s.stored = JsonObject(mapOf("area" to bowTie))
    assertEquals(listOf(ValidationIssue("walk", "other")), s.withoutUnchangedShapes(issues, response))
    // A different area is held to the rules, and so is a missing one.
    s.stored = JsonObject(mapOf("area" to polygon(0 to 0, 2 to 2, 2 to 0, 0 to 2)))
    assertEquals(issues, s.withoutUnchangedShapes(issues, response))
    s.stored = JsonObject(mapOf("area" to bowTie))
    assertEquals(issues, s.withoutUnchangedShapes(issues, JsonObject(emptyMap())))
    // A required error stays even when the value equals the stored one.
    val required = listOf(ValidationIssue("area", "This field is required."))
    assertEquals(required, s.withoutUnchangedShapes(required, response))
  }

  @Test
  fun aPathAndAnAreaAreQuestionsThePhoneCanAnswer() = runTest {
    val s = FormSession(shapeSchema, FakeEngine())
    assertEquals(org.gratisgis.field.feature.forms.model.QuestionKind.GEOSHAPE, s.model.find("area")?.kind)
    assertEquals(org.gratisgis.field.feature.forms.model.QuestionKind.GEOTRACE, s.model.find("walk")?.kind)
  }
}
