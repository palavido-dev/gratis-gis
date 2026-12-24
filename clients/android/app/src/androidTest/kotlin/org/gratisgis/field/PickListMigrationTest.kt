// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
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
  val compose = createEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  private val flow by lazy { FieldFlow(compose) }

  @After
  fun tearDown() {
    scenario?.close()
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
      PickListRefs.migrate(app.db)
      assertNotNull("the owner keeps the list the collection uses", app.db.forms().get(PickListRefs.key(mine, "pl1")))
      assertNull("a list no collection uses is dropped", app.db.forms().get(PickListRefs.key(mine, "unused")))
      assertNull("another person does not get it", app.db.forms().get(PickListRefs.key(someoneElse, "pl1")))
      assertEquals("the shared copies are gone", 0, app.db.forms().withPrefix(PickListRefs.KEY_PREFIX).size)
    }
  }
}
