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
import org.gratisgis.field.feature.forms.model.EntryIds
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

  private fun keyOf(snap: FormSnapshot, path: String) = org.gratisgis.field.feature.forms.model.EntryIds.keyFor(snap.response, path)

  @Test
  fun everyEntryGetsAnIdAndAFilesKeyThatSurvivesRemovingAnEarlierEntry() = runTest {
    val s = FormSession(entryFilesSchema, FakeEngine(), entryFiles = true)
    var snap = s.open(JsonObject(emptyMap()))
    snap = s.addEntry(snap, "visits")
    snap = s.addEntry(snap, "visits")
    snap = s.addEntry(snap, "visits")
    val key = s.entryKey(snap.response, "visits[1].photo")
    assertTrue(key, key.startsWith("visits[~"))
    snap = s.set(snap, "visits[1].photo", AnswerCodec.fromBlobIds(listOf("b2")))
    // The first entry goes: the same key names the same entry, now at position 0.
    assertEquals(listOf<String>(), s.entryBlobIds(snap.response, "visits", 0))
    snap = s.removeEntry(snap, "visits", 0)
    assertEquals("visits[0].photo", org.gratisgis.field.feature.forms.model.EntryIds.pathFor(snap.response, key))
    assertEquals(mapOf("visits[0].photo" to listOf("b2")), (s.submit(snap) as SubmitOutcome.Valid).blobs)
  }

  @Test
  fun theFilesOfARemovedEntryAreNamedForDeleting() = runTest {
    val s = FormSession(entryFilesSchema, FakeEngine(), entryFiles = true)
    var snap = s.open(JsonObject(emptyMap()))
    snap = s.addEntry(snap, "visits")
    snap = s.addEntry(snap, "visits")
    snap = s.set(snap, "visits[0].photo", AnswerCodec.fromBlobIds(listOf("a1", "a2")))
    snap = s.set(snap, "visits[1].photo", AnswerCodec.fromBlobIds(listOf("b1")))
    assertEquals(listOf("a1", "a2"), s.entryBlobIds(snap.response, "visits", 0))
    assertEquals(listOf("b1"), s.entryBlobIds(snap.response, "visits", 1))
  }

  @Test
  fun theRecordKeepsEntryIdsAndLeavesTheFileIdsOut() = runTest {
    val s = FormSession(entryFilesSchema, FakeEngine(), entryFiles = true)
    var snap = s.open(JsonObject(emptyMap()))
    snap = s.addEntry(snap, "visits")
    snap = s.set(snap, "visits[0].note", JsonPrimitive("x"), "x")
    snap = s.set(snap, "visits[0].photo", AnswerCodec.fromBlobIds(listOf("b1")))
    snap = s.set(snap, "p", AnswerCodec.fromBlobIds(listOf("t1")))
    val out = s.submit(snap) as SubmitOutcome.Valid
    val entry = ((out.properties["visits"] as JsonArray)[0]) as JsonObject
    assertEquals("x", (entry["note"] as JsonPrimitive).content)
    assertFalse(entry.containsKey("photo"))
    assertTrue(entry.containsKey("_eid"))
    assertFalse(out.properties.containsKey("p"))
    assertEquals(mapOf("visits[0].photo" to listOf("b1"), "p" to listOf("t1")), out.blobs)
  }

  @Test
  fun anEngineThatRebuildsTheResponseDoesNotLoseTheEntryIds() = runTest {
    val e = FakeEngine()
    // Pruning keeps only what the engine knows: no entry id.
    e.prune = { r -> org.gratisgis.field.feature.forms.model.EntryIds.strip(r) }
    val s = FormSession(entryFilesSchema, e, entryFiles = true)
    var snap = s.open(JsonObject(emptyMap()))
    snap = s.addEntry(snap, "visits")
    val out = s.submit(snap) as SubmitOutcome.Valid
    assertTrue(((out.properties["visits"] as JsonArray)[0] as JsonObject).containsKey("_eid"))
  }

  @Test
  fun aDraftFromBeforeEntriesHadIdsOpensWithIdsAndKeepsItsAnswers() = runTest {
    val s = FormSession(entryFilesSchema, FakeEngine(), entryFiles = true)
    val old = Json.parseToJsonElement("""{"visits":[{"note":"a"},{"note":"b"}],"p":["t1"]}""").jsonObject
    val snap = s.open(old)
    val list = snap.response["visits"] as JsonArray
    assertEquals(2, list.size)
    assertEquals("b", ((list[1] as JsonObject)["note"] as JsonPrimitive).content)
    assertTrue(keyOf(snap, "visits[1].photo")!!.startsWith("visits[~"))
    assertEquals(AnswerCodec.fromBlobIds(listOf("t1")), snap.response["p"])
  }

  @Test
  fun editingKeepsTheStoredFilesOfAnEntryAndGivesTheEntryAnId() = runTest {
    val s = FormSession(entryFilesSchema, FakeEngine(), entryFiles = true)
    val stored = Json.parseToJsonElement("""{"visits":[{"note":"a","photo":[{"name":"x.jpg","key":"k"}]}]}""").jsonObject
    val snap = s.open(stored)
    val out = s.submit(snap) as SubmitOutcome.Valid
    val entry = (out.properties["visits"] as JsonArray)[0] as JsonObject
    assertEquals(stored["visits"], EntryIds.strip(JsonObject(mapOf("visits" to out.properties["visits"]!!)))["visits"])
    assertTrue("the entry got an id", entry["_eid"] is JsonPrimitive)
    assertTrue("no new file", out.blobs.isEmpty())
  }

  @Test
  fun anOpenAndSaveWithNoChangeIsNotAnEditJustBecauseEntriesGotIds() = runTest {
    val s = FormSession(entryFilesSchema, FakeEngine(), entryFiles = true)
    val stored = Json.parseToJsonElement("""{"visits":[{"note":"a"},{"note":"b"}]}""").jsonObject
    val out = s.submit(s.open(stored)) as SubmitOutcome.Valid
    assertEquals(stored, EntryIds.strip(out.properties))
  }

  @Test
  fun anEditOfARecordNotYetSentKeepsTheEntryIdsEvenWhenTheEngineDropsThem() = runTest {
    // The record on the phone still holds the ids its held files are keyed to. The edit session (no entry files of
    // its own) must send them back, or the files would find no entry when the record goes out.
    val e = FakeEngine()
    e.calc = { r -> org.gratisgis.field.feature.forms.model.EntryIds.strip(r) }
    e.prune = { r -> org.gratisgis.field.feature.forms.model.EntryIds.strip(r) }
    val s = FormSession(entryFilesSchema, e)
    val unsent = Json.parseToJsonElement("""{"visits":[{"_eid":"aaa","note":"a"},{"_eid":"bbb","note":"b"}]}""").jsonObject
    var snap = s.open(unsent)
    snap = s.set(snap, "visits[1].note", JsonPrimitive("changed"), "changed")
    val out = s.submit(snap) as SubmitOutcome.Valid
    val list = out.properties["visits"] as JsonArray
    assertEquals("aaa", ((list[0] as JsonObject)["_eid"] as JsonPrimitive).content)
    assertEquals("bbb", ((list[1] as JsonObject)["_eid"] as JsonPrimitive).content)
    assertEquals("changed", ((list[1] as JsonObject)["note"] as JsonPrimitive).content)
  }

  @Test
  fun theEngineIsNeverShownAnEntryId() = runTest {
    val e = FakeEngine()
    val s = FormSession(entryFilesSchema, e)
    val snap = s.open(Json.parseToJsonElement("""{"visits":[{"_eid":"aaa","note":"a"}]}""").jsonObject)
    s.submit(snap)
    assertFalse(e.validated.joinToString().contains("_eid"))
  }
}
