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
}
