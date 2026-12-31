// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.feature.sync.PickListRefs
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** Pick lists kept under one key for everyone who used the phone go to the person who downloaded the collection, and to no one else. */
@RunWith(AndroidJUnit4::class)
class PickListMigrationTest {

  @get:Rule
  val compose = fieldEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  private val flow by lazy { FieldFlow(compose) }

  @After
  fun tearDown() {
    app.pickListsMigrated = kotlinx.coroutines.CompletableDeferred(true)
    scenario?.close()
    // The manual position these tests install must not outlive them: the next test would start with it.
    app.useLocationSource(null)
  }

  @Test
  fun anOldSharedListGoesToTheOwnerOfTheCollectionThatUsesItAndNoOneElse() {
    FixtureSession.install(signedIn = true)
    flow.useManualLocation()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    val form = """{"schemaVersion":1,"id":"${FixturePortal.Ids.FORM}","title":"T","questions":[{"id":"soil","type":"select-one","label":"Soil","pickListId":"pl1","choices":[]}]}"""
    flow.bindForm(form)
    val mine = checkNotNull(app.accountScope())
    val someoneElse = AccountScope("another-person", mine.portal)
    runBlocking(Dispatchers.IO) {
      app.db.forms().upsert(FormEntity(PickListRefs.KEY_PREFIX + "pl1", """{"entries":[{"code":"a","label":"A"}]}""", null, "t"))
      app.db.forms().upsert(FormEntity(PickListRefs.KEY_PREFIX + "unused", """{"entries":[{"code":"b","label":"B"}]}""", null, "t"))
      assertEquals(true, PickListRefs.migrate(app.db))
      assertNotNull("the owner keeps the list the collection uses", app.db.forms().get(PickListRefs.key(mine, "pl1")))
      assertNull("a list no collection uses is dropped", app.db.forms().get(PickListRefs.key(mine, "unused")))
      assertNull("another person does not get it", app.db.forms().get(PickListRefs.key(someoneElse, "pl1")))
      assertEquals("the shared copies are gone", 0, app.db.forms().withPrefix(PickListRefs.KEY_PREFIX).size)
    }
  }

  private fun setUpOldList() {
    FixtureSession.install(signedIn = true)
    flow.useManualLocation()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    flow.bindForm("""{"schemaVersion":1,"id":"${FixturePortal.Ids.FORM}","title":"T","questions":[{"id":"soil","type":"select-one","label":"Soil","pickListId":"pl1","choices":[]}]}""")
    runBlocking(Dispatchers.IO) {
      app.db.forms().upsert(FormEntity(PickListRefs.KEY_PREFIX + "pl1", """{"entries":[{"code":"a","label":"A"}]}""", null, "t"))
    }
  }

  @Test
  fun aReadDuringTheMoveWaitsForItAndSeesTheList() {
    setUpOldList()
    val gate = kotlinx.coroutines.CompletableDeferred<Boolean>()
    app.pickListsMigrated = gate
    runBlocking(Dispatchers.IO) {
      val read = async { org.gratisgis.field.ui.formcapture.PickListSchemas.choicesOf(app, setOf("pl1")) }
      delay(300)
      assertEquals("the read is waiting for the move", false, read.isCompleted)
      gate.complete(PickListRefs.migrate(app.db))
      assertEquals(listOf("a"), read.await()["pl1"]!!.map { it.value })
    }
  }

  @Test
  fun aReadAfterAFailedMoveFallsBackToTheSharedListOnlyForAnOwnedCollection() {
    setUpOldList()
    val mine = checkNotNull(app.accountScope())
    runBlocking(Dispatchers.IO) {
      assertNotNull("the owner reads it", PickListRefs.read(app.db, mine, "pl1", migrated = false))
      assertNull("someone who owns no collection that names it does not", PickListRefs.read(app.db, AccountScope("another-person", mine.portal), "pl1", migrated = false))
      assertNull("and once the move has succeeded the shared copy is never read", PickListRefs.read(app.db, mine, "pl1", migrated = true))
    }
    app.pickListsMigrated = kotlinx.coroutines.CompletableDeferred(false)
    runBlocking(Dispatchers.IO) {
      assertEquals(listOf("a"), org.gratisgis.field.ui.formcapture.PickListSchemas.choicesOf(app, setOf("pl1"))["pl1"]!!.map { it.value })
    }
  }

  @Test
  fun aMoveThatTakesTooLongCountsAsNotDoneAfterTheCap() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    app.pickListsMigrated = kotlinx.coroutines.CompletableDeferred<Boolean>()
    runBlocking(Dispatchers.IO) {
      assertEquals(false, org.gratisgis.field.ui.formcapture.PickListSchemas.moved(app, waitMs = 300))
    }
  }

  @Test
  fun aMoveThatCommitsBetweenTheTwoReadsStillShowsTheList() {
    setUpOldList()
    val mine = checkNotNull(app.accountScope())
    runBlocking(Dispatchers.IO) {
      val row = PickListRefs.read(app.db, mine, "pl1", migrated = false, betweenReads = { PickListRefs.migrate(app.db) })
      assertNotNull("the shared copy was gone by then, so the person's own copy is read once more", row)
    }
  }

  @Test
  fun aMoveKeepsAListThePersonAlreadyHasUnderTheirOwnKey() {
    setUpOldList()
    val mine = checkNotNull(app.accountScope())
    runBlocking(Dispatchers.IO) {
      app.db.forms().upsert(FormEntity(PickListRefs.key(mine, "pl1"), """{"entries":[{"code":"newer","label":"N"}]}""", null, "t2"))
      assertEquals(true, PickListRefs.migrate(app.db))
      assertEquals("the newer list stays", "t2", app.db.forms().get(PickListRefs.key(mine, "pl1"))?.cachedAt)
      assertEquals("the shared copy is gone", 0, app.db.forms().withPrefix(PickListRefs.KEY_PREFIX).size)
    }
  }

  @Test
  fun removingTheCollectionDropsThePersonsOwnListsItNamedAndNoOneElses() {
    setUpOldList()
    val mine = checkNotNull(app.accountScope())
    val other = AccountScope("another-person", mine.portal)
    runBlocking(Dispatchers.IO) {
      for ((scope, id) in listOf(mine to "pl1", mine to "pl-other", other to "pl1")) {
        app.db.forms().upsert(FormEntity(PickListRefs.key(scope, id), """{"entries":[{"code":"a","label":"A"}]}""", null, "t"))
      }
      assertEquals(true, org.gratisgis.field.feature.offline.CollectionRemoval(app.db, app.blobStore).remove(mine, FixturePortal.Ids.COLLECTION))
      assertNull("the list the removed collection named is gone", app.db.forms().get(PickListRefs.key(mine, "pl1")))
      assertNotNull("a list it did not name is left", app.db.forms().get(PickListRefs.key(mine, "pl-other")))
      assertNotNull("another person's list is never touched", app.db.forms().get(PickListRefs.key(other, "pl1")))
    }
  }

  @Test
  fun clearingAnAccountDropsEveryListItHoldsThatNoCollectionStillNames() {
    setUpOldList()
    val mine = checkNotNull(app.accountScope())
    val other = AccountScope("another-person", mine.portal)
    runBlocking(Dispatchers.IO) {
      for ((scope, id) in listOf(mine to "pl1", mine to "pl-other", other to "pl1")) {
        app.db.forms().upsert(FormEntity(PickListRefs.key(scope, id), """{"entries":[{"code":"a","label":"A"}]}""", null, "t"))
      }
      PickListRefs.dropUnused(app.db, mine)
      assertNotNull("a list a collection it still owns names stays", app.db.forms().get(PickListRefs.key(mine, "pl1")))
      assertNull("a list nothing names goes", app.db.forms().get(PickListRefs.key(mine, "pl-other")))
      assertNotNull("another person's list is never touched", app.db.forms().get(PickListRefs.key(other, "pl1")))
    }
  }

  @Test
  fun aSweepThatCannotReadAFormTheCollectionIsBoundToDeletesNothing() {
    setUpOldList()
    val mine = checkNotNull(app.accountScope())
    runBlocking(Dispatchers.IO) {
      app.db.forms().upsert(FormEntity(PickListRefs.key(mine, "pl-other"), """{"entries":[{"code":"a","label":"A"}]}""", null, "t"))
      app.db.forms().upsert(FormEntity(FixturePortal.Ids.FORM, "this is not a form", null, "t"))
      assertEquals("the sweep says it was stopped", false, PickListRefs.dropUnused(app.db, mine))
      assertNotNull("so the list nothing names is still there", app.db.forms().get(PickListRefs.key(mine, "pl-other")))
    }
  }

  /** Work of this person in collections someone else owns and in one nobody owns, and a draft started on the live map (no layers). */
  private suspend fun othersCollections(mine: AccountScope) {
    fun fields(id: String) = """[{"name":"a","domain":{"type":"coded-value-ref","pickListItemId":"$id"}}]"""
    for ((cid, owner, list) in listOf(Triple("c2", "u2" as String?, "plShared"), Triple("c3", null, "plNoOwner"))) {
      app.db.collections().upsert(org.gratisgis.field.core.database.CollectionEntity(cid, "C", "m", "{}", "t", owner, if (owner == null) null else mine.portal))
      app.db.layers().upsertAll(listOf(org.gratisgis.field.core.database.LayerEntity(cid, "dl", "pts", "Points", "Point", fields(list), "h", "open", true, null)))
      app.db.drafts().upsert(org.gratisgis.field.core.database.DraftEntity("d-$cid", cid, "f", "pts", "dl", "{}", "t", mine.userId, mine.portal))
    }
    app.db.forms().upsert(FormEntity("live-form", """{"questions":[{"id":"q","type":"select-one","pickListId":"plLive"}]}""", null, "t"))
    app.db.drafts().upsert(org.gratisgis.field.core.database.DraftEntity("d-live", "gone", "live-form", null, null, "{}", "t", mine.userId, mine.portal))
    for (id in listOf("plShared", "plNoOwner", "plLive", "pl-other")) {
      app.db.forms().upsert(FormEntity(PickListRefs.key(mine, id), """{"entries":[{"code":"a","label":"A"}]}""", null, "t"))
    }
  }

  @Test
  fun anOpenDraftKeepsItsListInACollectionSomeoneElseOwnsOrNoOneOwnsOrNoneAtAll() {
    setUpOldList()
    val mine = checkNotNull(app.accountScope())
    runBlocking(Dispatchers.IO) {
      othersCollections(mine)
      assertEquals(true, PickListRefs.dropUnused(app.db, mine))
      for (id in listOf("plShared", "plNoOwner", "plLive")) assertNotNull("$id is kept for the draft that uses it", app.db.forms().get(PickListRefs.key(mine, id)))
      assertNull("a list nothing names goes", app.db.forms().get(PickListRefs.key(mine, "pl-other")))
    }
  }

  @Test
  fun removingACollectionKeepsAListAnotherPersonsCollectionWithMyDraftNames() {
    setUpOldList()
    val mine = checkNotNull(app.accountScope())
    runBlocking(Dispatchers.IO) {
      othersCollections(mine)
      app.db.forms().upsert(FormEntity(PickListRefs.key(mine, "pl1"), """{"entries":[]}""", null, "t"))
      // c2 (someone else's) also names pl1, with my draft in it.
      app.db.layers().upsertAll(listOf(org.gratisgis.field.core.database.LayerEntity("c2", "dl", "two", "Two", "Point",
        """[{"name":"a","domain":{"type":"coded-value-ref","pickListItemId":"pl1"}}]""", "h", "open", true, null)))
      assertEquals(true, org.gratisgis.field.feature.offline.CollectionRemoval(app.db, app.blobStore).remove(mine, FixturePortal.Ids.COLLECTION))
      assertNotNull("pl1 is still named by the collection my draft belongs to", app.db.forms().get(PickListRefs.key(mine, "pl1")))
    }
  }

  @Test
  fun anUnsentRecordWithNoDraftKeepsItsListInACollectionSomeoneElseOwns() {
    setUpOldList()
    val mine = checkNotNull(app.accountScope())
    runBlocking(Dispatchers.IO) {
      othersCollections(mine)
      for (cid in listOf("c2", "c3")) {
        app.db.drafts().delete("d-$cid")
        app.db.queue().upsert(org.gratisgis.field.core.database.QueueEntity(
          id = "q-$cid", collectionId = cid, op = "insert", dataLayerId = "dl", layerKey = "pts", globalId = "g-$cid",
          geometryJson = null, propertiesJson = "{}", queuedAt = "t", schemaHash = "h", syncStatus = "pending",
          failureJson = null, lastAttemptAt = null, retryCount = null, ownerUserId = mine.userId, portal = mine.portal,
        ))
      }
      assertEquals(true, PickListRefs.dropUnused(app.db, mine))
      for (id in listOf("plShared", "plNoOwner")) assertNotNull("$id is kept for the unsent record that uses it", app.db.forms().get(PickListRefs.key(mine, id)))
    }
  }
}
