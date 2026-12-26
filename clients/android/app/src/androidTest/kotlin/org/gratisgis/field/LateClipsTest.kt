// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.DraftEntity
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.feature.camera.MediaSaver
import org.gratisgis.field.feature.camera.PhotoTarget
import org.gratisgis.field.ui.details.EditDrafts
import org.gratisgis.field.ui.details.FeatureRef
import org.gratisgis.field.ui.formcapture.LateClips
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * A recording that finishes after the form of its record was closed goes into the record's stored draft or kept edit,
 * and is removed (and reported) when there is nowhere to put it.
 */
@RunWith(AndroidJUnit4::class)
class LateClipsTest {

  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  private val ids = FixturePortal.Ids
  private lateinit var me: AccountScope
  private val late by lazy { LateClips(app) }

  @Before
  fun signIn() {
    FixtureSession.install(signedIn = true)
    // No screen is launched here, so the app connects to the fixture portal from its cached sign-in the way a screen would.
    app.outboxEnvironment.accountScope()
    me = checkNotNull(app.accountScope())
  }

  private fun target(
    globalId: String, question: String = "voice", counts: Map<String, Int> = emptyMap(), keys: Map<String, String> = emptyMap(),
    lineage: String? = if (keys.isEmpty()) null else "L",
  ) = PhotoTarget(ids.COLLECTION, ids.DATA_LAYER, "points", globalId, question, entryCounts = counts, entryKeys = keys, entryLineage = lineage)

  private fun clip(target: PhotoTarget, owner: AccountScope = me): BlobEntity = runBlocking(Dispatchers.IO) {
    MediaSaver(app.blobStore).saveBytes(target, owner, byteArrayOf(1, 2, 3), "m4a", "audio/mp4", "clip.m4a")
  }

  private fun draft(globalId: String, response: String) = DraftEntity(
    id = globalId, collectionId = ids.COLLECTION, formId = "f", layerKey = "points", dataLayerId = ids.DATA_LAYER,
    responseJson = response, updatedAt = "2026-12-25T10:00:00Z", ownerUserId = me.userId, portal = me.portal,
  )

  private fun answerIds(text: String, question: String = "voice") =
    Json.parseToJsonElement(text).jsonObject[question]?.jsonArray?.map { (it as JsonPrimitive).content }.orEmpty()

  @Test
  fun aClipRecordedForANewRecordGoesIntoItsStoredDraft() = runBlocking(Dispatchers.IO) {
    app.db.drafts().upsert(draft("rec-1", """{"name":"Outfall"}"""))
    val t = target("rec-1")
    val row = clip(t)
    assertTrue(late.add(t, row.id))
    val saved = checkNotNull(app.db.drafts().get("rec-1"))
    assertEquals(listOf(row.id), answerIds(saved.responseJson))
    assertEquals("the other answers are untouched", "Outfall", Json.parseToJsonElement(saved.responseJson).jsonObject["name"].let { (it as JsonPrimitive).content })
    assertEquals("and the clip is still held", BlobStates.HELD, app.db.blobs().get(row.id)?.state)
  }

  @Test
  fun aClipRecordedForAnEditGoesIntoItsKeptEdit() = runBlocking(Dispatchers.IO) {
    val ref = FeatureRef(ids.COLLECTION, ids.DATA_LAYER, "points", "feat-1")
    val key = EditDrafts.key(me, ref)
    EditDrafts.keep(app.db, key, EditDrafts.Draft("""{"answers":{"name":"x"},"photos":{},"attachments":[]}""", "base", JsonObject(emptyMap())))
    EditDrafts.settle()
    val t = target("feat-1")
    val row = clip(t)
    assertTrue(late.add(t, row.id))
    val kept = (EditDrafts.find(app.db, key) as EditDrafts.Found.Readable).draft
    val photos = Json.parseToJsonElement(kept.edit).jsonObject["photos"]!!.jsonObject
    assertEquals(listOf(row.id), photos["voice"]!!.jsonArray.map { (it as JsonPrimitive).content })
    assertEquals("the base version is kept", "base", kept.base)
  }

  @Test
  fun aClipForARecordThatWasSentOrDiscardedIsRemovedAndReportedNotAdded() = runBlocking(Dispatchers.IO) {
    val t = target("gone-1")
    val row = clip(t)
    assertFalse(late.add(t, row.id))
    assertNull("the file and its row are gone", app.db.blobs().get(row.id))
  }

  @Test
  fun aKeptEditThatCannotBeReadIsLeftAloneAndTheClipStays() = runBlocking(Dispatchers.IO) {
    val key = EditDrafts.key(me, FeatureRef(ids.COLLECTION, ids.DATA_LAYER, "points", "feat-2"))
    app.db.forms().upsert(FormEntity(key, "not an edit", null, "t"))
    val t = target("feat-2")
    val row = clip(t)
    assertFalse(late.add(t, row.id))
    assertEquals("not an edit", app.db.forms().get(key)?.schemaJson)
    assertNotNull("an unreadable edit is not proof the record is gone", app.db.blobs().get(row.id))
  }

  @Test
  fun aClipOfAnAccountThatIsNoLongerSignedInStaysWithItsAccount() = runBlocking(Dispatchers.IO) {
    val other = AccountScope("someone-else", me.portal)
    val t = target("rec-3")
    val row = clip(t, owner = other)
    assertFalse(late.add(t, row.id))
    assertNotNull("it is left with its account, like that account's other held files", app.db.blobs().get(row.id))
  }

  @Test
  fun aClipInARepeatingEntryOnlyGoesInWhenTheGroupStillHasTheSameNumberOfEntries() = runBlocking(Dispatchers.IO) {
    val response = """{"visits":[{"note":"a"},{"note":"b"}]}"""
    app.db.drafts().upsert(draft("rec-4", response))
    // Recorded for entry 1 of 2; an entry was removed meanwhile, so the index could now point at another one.
    val stale = target("rec-4", "visits[1].voice", counts = mapOf("visits" to 3))
    val lost = clip(stale)
    assertFalse(late.add(stale, lost.id))
    assertEquals("the draft is unchanged", response, app.db.drafts().get("rec-4")?.responseJson)
    // The same count: the clip goes into that entry.
    val ok = target("rec-4", "visits[1].voice", counts = mapOf("visits" to 2))
    val row = clip(ok)
    assertTrue(late.add(ok, row.id))
    val visits = Json.parseToJsonElement(checkNotNull(app.db.drafts().get("rec-4")).responseJson).jsonObject["visits"]!!.jsonArray
    assertEquals(listOf(row.id), visits[1].jsonObject["voice"]!!.jsonArray.map { (it as JsonPrimitive).content })
    assertNull("the other entry has none", visits[0].jsonObject["voice"])
  }

  @Test
  fun aDraftThatCannotBeReadKeepsTheClipAndItsRow() = runBlocking(Dispatchers.IO) {
    app.db.drafts().upsert(draft("rec-5", "not json"))
    val t = target("rec-5")
    val row = clip(t)
    // Not "nowhere to put it": the record exists, so the recording must not be thrown away.
    assertFalse(late.add(t, row.id))
    assertNotNull(app.db.blobs().get(row.id))
    assertEquals("not json", app.db.drafts().get("rec-5")?.responseJson)
  }

  @Test
  fun aDraftThatIsNotAnObjectKeepsTheClipToo() = runBlocking(Dispatchers.IO) {
    app.db.drafts().upsert(draft("rec-6", "[]"))
    val t = target("rec-6")
    val row = clip(t)
    assertFalse(late.add(t, row.id))
    assertNotNull(app.db.blobs().get(row.id))
    assertEquals("[]", app.db.drafts().get("rec-6")?.responseJson)
  }

  @Test
  fun aKeptEditQueuedBeforeAnUpdateIsWrittenBeforeItReadsEvenWhenTheWriteIsSlow() = runBlocking(Dispatchers.IO) {
    val key = EditDrafts.key(me, FeatureRef(ids.COLLECTION, ids.DATA_LAYER, "points", "feat-10"))
    for (i in 1..20) {
      EditDrafts.keep(app.db, key, EditDrafts.Draft("""{"answers":{"n":"$i"}}""", "obs", JsonObject(emptyMap())))
    }
    var seen = ""
    val result = EditDrafts.update(app.db, key) { seen = it.edit; it }
    assertEquals(EditDrafts.Update.Changed, result)
    assertEquals("""{"answers":{"n":"20"}}""", seen)
  }

  @Test
  fun aKeptEditIsReadAndWrittenInOneStepOfItsQueue() = runBlocking(Dispatchers.IO) {
    val ref = FeatureRef(ids.COLLECTION, ids.DATA_LAYER, "points", "feat-9")
    val key = EditDrafts.key(me, ref)
    val first = EditDrafts.Draft("""{"answers":{"name":"a"}}""", "obs", JsonObject(emptyMap()))
    EditDrafts.keep(app.db, key, first)
    // A newer save queued before the late write is what the late write starts from, never an older copy.
    EditDrafts.keep(app.db, key, first.copy(edit = """{"answers":{"name":"newer"}}"""))
    val result = EditDrafts.update(app.db, key) { it.copy(edit = it.edit.replace("}}", ",\"x\":\"y\"}}")) }
    assertEquals(EditDrafts.Update.Changed, result)
    val now = (EditDrafts.find(app.db, key) as EditDrafts.Found.Readable).draft
    assertTrue(now.edit, now.edit.contains("newer") && now.edit.contains("\"x\""))
    assertEquals(EditDrafts.Update.Refused, EditDrafts.update(app.db, key) { null })
    EditDrafts.keep(app.db, key, null)
    EditDrafts.settle()
    assertEquals(EditDrafts.Update.Missing, EditDrafts.update(app.db, key) { it })
  }

  @Test
  fun aClipForAnEntryGoesIntoItsStoredDraftByIdWhereverTheEntryIsNow() = runBlocking(Dispatchers.IO) {
    // Entry "b" is the first one now: the entry before it was removed and another added since the recording began.
    app.db.drafts().upsert(draft("rec-5", """{"visits":[{"note":"two"},{"note":"new"}],"_entryIds":{"visits":["b","n"]},"_entryIdsLineage":"L"}"""))
    val t = target("rec-5", "visits[1].voice", counts = mapOf("visits" to 2), keys = mapOf("visits" to "b"))
    val row = clip(t)
    assertTrue(late.add(t, row.id))
    val saved = Json.parseToJsonElement(checkNotNull(app.db.drafts().get("rec-5")).responseJson).jsonObject
    val visits = saved["visits"]!!.jsonArray
    assertEquals(listOf(row.id), visits[0].jsonObject["voice"]?.jsonArray?.map { (it as JsonPrimitive).content })
    assertNull("not the entry that has that position now", visits[1].jsonObject["voice"])
    assertNotNull("the ids stay with the answers", saved["_entryIds"])
  }

  @Test
  fun aClipForAnEntryRemovedFromItsStoredDraftIsRemoved() = runBlocking(Dispatchers.IO) {
    app.db.drafts().upsert(draft("rec-6", """{"visits":[{"note":"a"},{"note":"new"}],"_entryIds":{"visits":["a","n"]},"_entryIdsLineage":"L"}"""))
    val t = target("rec-6", "visits[1].voice", counts = mapOf("visits" to 2), keys = mapOf("visits" to "b"))
    val row = clip(t)
    assertFalse(late.add(t, row.id))
    assertNull("its entry is gone, so the file is too", app.db.blobs().get(row.id))
  }

  @Test
  fun aClipForAnEntryOfADraftSavedWithoutIdsKeepsTheFileAndTheDraft() = runBlocking(Dispatchers.IO) {
    val text = """{"visits":[{"note":"a"},{"note":"b"}]}"""
    app.db.drafts().upsert(draft("rec-7", text))
    val t = target("rec-7", "visits[1].voice", counts = mapOf("visits" to 2), keys = mapOf("visits" to "b"))
    val row = clip(t)
    assertFalse(late.add(t, row.id))
    assertNotNull("the entry cannot be proven, so the file stays", app.db.blobs().get(row.id))
    assertEquals(text, checkNotNull(app.db.drafts().get("rec-7")).responseJson)
  }

  @Test
  fun aClipForAnEntryGoesIntoItsKeptEditByIdAndWithoutIdsTheFileStays() = runBlocking(Dispatchers.IO) {
    val ref = FeatureRef(ids.COLLECTION, ids.DATA_LAYER, "points", "feat-10")
    val key = EditDrafts.key(me, ref)
    EditDrafts.keep(app.db, key, EditDrafts.Draft(
      """{"answers":{"visits":[{"note":"two"},{"note":"new"}]},"entryIds":{"visits":["b","n"]},"entryIdsLineage":"L","photos":{},"attachments":[]}""", "base", JsonObject(emptyMap())))
    EditDrafts.settle()
    val t = target("feat-10", "visits[1].voice", counts = mapOf("visits" to 2), keys = mapOf("visits" to "b"))
    val row = clip(t)
    assertTrue(late.add(t, row.id))
    val kept = (EditDrafts.find(app.db, key) as EditDrafts.Found.Readable).draft
    val answers = Json.parseToJsonElement(kept.edit).jsonObject["answers"]!!.jsonObject
    assertEquals(listOf(row.id), answers["visits"]!!.jsonArray[0].jsonObject["voice"]?.jsonArray?.map { (it as JsonPrimitive).content })
    // The same edit kept before ids were stored: nothing is guessed, the edit is untouched and the file stays.
    val older = ref.copy(globalId = "feat-11")
    val olderKey = EditDrafts.key(me, older)
    val olderText = """{"answers":{"visits":[{"note":"a"},{"note":"b"}]},"photos":{},"attachments":[]}"""
    EditDrafts.keep(app.db, olderKey, EditDrafts.Draft(olderText, "base", JsonObject(emptyMap())))
    EditDrafts.settle()
    val t2 = target("feat-11", "visits[1].voice", counts = mapOf("visits" to 2), keys = mapOf("visits" to "b"))
    val row2 = clip(t2)
    assertFalse(late.add(t2, row2.id))
    assertNotNull(app.db.blobs().get(row2.id))
    assertEquals(olderText, (EditDrafts.find(app.db, olderKey) as EditDrafts.Found.Readable).draft.edit)
  }

  @Test
  fun aClipForADraftStoredByAnotherOpeningKeepsTheFileAndTheDraft() = runBlocking(Dispatchers.IO) {
    // The recording began under family "L"; the draft holds the ids another opening made ("OTHER"), and "b" is not among them.
    val text = """{"visits":[{"note":"a"},{"note":"b"}],"_entryIds":{"visits":["y1","y2"]},"_entryIdsLineage":"OTHER"}"""
    app.db.drafts().upsert(draft("rec-8", text))
    val t = target("rec-8", "visits[1].voice", counts = mapOf("visits" to 2), keys = mapOf("visits" to "b"))
    val row = clip(t)
    assertFalse(late.add(t, row.id))
    assertNotNull("its entry may well be there: the file is kept", app.db.blobs().get(row.id))
    assertEquals(text, checkNotNull(app.db.drafts().get("rec-8")).responseJson)
  }
}
