// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.DraftEntity
import org.gratisgis.field.core.database.EditDraftKeys
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.core.testing.FixtureTokens
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.offline.CollectionRemoval
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant

/**
 * Work saved by a form that was open on a collection while the collection was removed from the phone. The removal is
 * done, then the form closes (and saves its draft). The draft is kept: the question these tests answer is whether the
 * person can still find it and resume it, with the collection still removed and after downloading it again.
 */
@RunWith(AndroidJUnit4::class)
class DraftAfterRemovalTest {
  @get:Rule
  val compose = createEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val flow by lazy { FieldFlow(compose) }
  private val app get() = flow.app
  private val collectionId get() = flow.ids.COLLECTION
  private val scope get() = AccountScope(FixtureTokens.SUBJECT, AccountScope.portalKey("${FixtureSession.portal.baseUrl}/api"))

  @After
  fun tearDown() {
    scenario?.close()
    app.useLocationSource(null)
    flow.goOnline()
  }

  private fun drafts() = runBlocking(Dispatchers.IO) { app.db.drafts().forCollection(collectionId) }

  /** The form is open on a placed point, then the collection is removed under it, then the form is left (it saves). */
  private fun saveDraftWhileRemoved() {
    FixtureSession.install(signedIn = true)
    flow.useManualLocation()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    flow.bindForm(FieldFlow.NO_PHOTO_FORM)
    flow.goOffline()
    flow.openOnMap()
    flow.placePointAtCrosshair()
    flow.waitFor(what = "the placed draft") { drafts().singleOrNull()?.geometryJson != null }

    val result = runBlocking(Dispatchers.IO) { CollectionRemoval(app.db, app.blobStore).removeConfirmed(scope, collectionId, confirmed = null) }
    assertEquals(CollectionRemoval.Result.Removed, result)
    assertTrue("the copy is gone", runBlocking(Dispatchers.IO) { app.db.layers().forCollection(collectionId) }.isEmpty())

    flow.tap("form.back")
    flow.waitFor(what = "the form to close") { !flow.hasTag("capture.form") }
    flow.waitFor(what = "the draft saved after the removal") { drafts().size == 1 }
    assertNull("the collection row is gone", runBlocking(Dispatchers.IO) { app.db.collections().get(collectionId) })
  }

  @Test
  fun aDraftSavedAfterTheRemovalSaysItNeedsTheDownloadAndIsKept() {
    saveDraftWhileRemoved()
    flow.reopenCollectionPage()
    Screenshots.captureScreen("draft-after-removal-page")
    flow.waitFor(what = "the draft listed on the removed collection's page") { flow.hasTag("collection.draft") }
    flow.tap("collection.draft")
    flow.waitForTag("draft.download.dialog")
    Screenshots.captureScreen("draft-after-removal-dialog")
    // Offline, there is nothing to offer but the reason; the draft stays.
    assertFalse(flow.hasTag("draft.download.confirm"))
    flow.tap("draft.download.dismiss")
    assertEquals(1, drafts().size)
  }

  @Test
  fun aDraftSavedAfterTheRemovalOpensAfterDownloadingAgain() {
    saveDraftWhileRemoved()
    flow.goOnline()
    flow.reopenCollectionPage()
    flow.download()
    flow.bindForm(FieldFlow.NO_PHOTO_FORM)
    flow.waitFor(what = "the draft still there") { drafts().size == 1 }
    flow.waitFor(what = "the draft listed after downloading again") { flow.hasTag("collection.draft") }
    flow.openDraft("the draft's form") { flow.hasTag("capture.form") }
    Screenshots.captureScreen("draft-after-removal-redownloaded")
    assertTrue(flow.hasTag("capture.form"))
  }

  /** A draft on a table has no place, and used to be hidden once the layers were gone: it is listed and says why it cannot open. */
  @Test
  fun aTableDraftOfARemovedCollectionIsListedAndSaysWhy() {
    saveDraftWhileRemoved()
    runBlocking(Dispatchers.IO) {
      app.db.drafts().upsert(
        DraftEntity(
          id = "table-draft", collectionId = collectionId, formId = "points", layerKey = "points", dataLayerId = flow.ids.DATA_LAYER,
          responseJson = "{}", updatedAt = Instant.now().plusSeconds(60).toString(), ownerUserId = FixtureTokens.SUBJECT, portal = scope.portal,
        ),
      )
    }
    flow.reopenCollectionPage()
    flow.waitFor(what = "both drafts listed") { compose.onAllNodesWithTag("collection.draft").fetchSemanticsNodes().size == 2 }
    // The newest first: the table draft.
    compose.onAllNodesWithTag("collection.draft")[0].performScrollTo().performClick()
    flow.waitForTag("draft.download.dialog")
    assertFalse(flow.hasTag("draft.download.confirm"))
    flow.tap("draft.download.dismiss")
    assertEquals(2, drafts().size)
  }

  /** A kept edit (an unfinished edit of a record) written after the removal: counted and kept, and counted again after downloading. */
  @Test
  fun aKeptEditSavedAfterTheRemovalIsStillCountedAfterDownloadingAgain() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    runBlocking(Dispatchers.IO) { CollectionRemoval(app.db, app.blobStore).removeConfirmed(scope, collectionId, confirmed = null) }
    val key = EditDraftKeys.record(scope, collectionId, flow.ids.DATA_LAYER, "points", "g-kept")
    runBlocking(Dispatchers.IO) { app.db.forms().upsert(FormEntity(key, "{}", null, Instant.now().toString())) }
    val removed = runBlocking(Dispatchers.IO) { CollectionRemoval(app.db, app.blobStore).preview(scope, collectionId) }
    assertEquals("the kept edit counts with the drafts while removed", 1, removed.drafts)
    flow.goOnline()
    // The removal leaves the page on screen, so the download starts from it.
    flow.download()
    val again = runBlocking(Dispatchers.IO) { CollectionRemoval(app.db, app.blobStore).preview(scope, collectionId) }
    assertEquals("and after downloading again", 1, again.drafts)
    assertFalse(again.ids.isEmpty())
  }
}
