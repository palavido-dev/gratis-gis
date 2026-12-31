// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.testing.FixtureTokens
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.util.UUID

/**
 * "Remove from device": a collection taken offline can be taken off the
 * device again. With nothing unsent it is one confirmation; with unsent
 * edits it says how many and asks a second time before anything goes.
 */
@RunWith(AndroidJUnit4::class)
class CollectionRemovalTest {

  @get:Rule
  val compose = fieldEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val flow by lazy { FieldFlow(compose) }
  private val app get() = flow.app
  private val collectionId get() = flow.ids.COLLECTION
  private val scope get() = AccountScope(FixtureTokens.SUBJECT, AccountScope.portalKey("${FixtureSession.portal.baseUrl}/api"))

  @Before
  fun launchAndDownload() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
  }

  /** Holds a kept edit's write in the test that needs it; opened first in tearDown so a failed test never leaves the queue stuck. */
  private val editGate = kotlinx.coroutines.CompletableDeferred<Unit>()

  @After
  fun tearDown() {
    editGate.complete(Unit)
    org.gratisgis.field.ui.details.EditDrafts.beforeWrite = {}
    scenario?.close()
    flow.goOnline()
  }

  private fun features() = runBlocking(Dispatchers.IO) { app.db.features().countForCollection(collectionId) }
  private fun layers() = runBlocking(Dispatchers.IO) { app.db.layers().forCollection(collectionId) }
  private fun queue() = runBlocking(Dispatchers.IO) { app.db.queue().forCollection(collectionId) }

  private fun tapRemove() {
    compose.onNodeWithTag("collection.remove").performScrollTo().performClick()
    flow.waitForTag("collection.remove.dialog")
  }

  @Test
  fun removingACollectionWithNothingUnsentIsOneConfirmationAndFreesItsData() {
    assertTrue(flow.isDownloaded())
    assertTrue(features() > 0)
    tapRemove()
    assertFalse("nothing is unsent, so nothing is warned about", flow.hasTag("collection.remove.unsent"))
    flow.tap("collection.remove.confirm")
    flow.waitFor(what = "the copy to go") { !flow.isDownloaded() }
    assertEquals(0, features())
    assertTrue(layers().isEmpty())
    // The page now offers the download again.
    flow.waitForTag("collection.download")
    assertFalse(flow.hasTag("collection.remove"))
  }

  @Test
  fun aKeptEditStillQueuedWhenRemovalStartsIsNotLostOrBroughtBackAfterTheCopyIsGone() {
    val edits = org.gratisgis.field.ui.details.EditDrafts
    val key = org.gratisgis.field.core.database.EditDraftKeys.record(scope, collectionId, "dl", "pts", "g1")
    val prefix = org.gratisgis.field.core.database.EditDraftKeys.prefix(scope, collectionId)
    // The edit's write is asked for and held, so it is still queued when Remove is confirmed.
    edits.beforeWrite = { editGate.await() }
    edits.keep(app.db, key, org.gratisgis.field.ui.details.EditDrafts.Draft(edit = "e1", base = null, properties = kotlinx.serialization.json.JsonObject(emptyMap())))
    tapRemove()
    // Nothing unsent is counted yet, so one confirmation starts the removal, which now waits for the held write.
    flow.tap("collection.remove.confirm")
    // The removal runs in the background and waits for the held write: give it time to go wrong, and say so if it did.
    runCatching { flow.waitFor(timeoutMs = 5_000, what = "the copy to go") { !flow.isDownloaded() } }
    assertTrue("the removal waits for the queued edit", flow.isDownloaded())
    editGate.complete(Unit)
    // The write lands, the removal sees work it was not told about and asks again instead of deleting it.
    flow.waitForTag("collection.remove.dialog")
    assertTrue("the copy is still on the device", flow.isDownloaded())
    val kept = runBlocking(Dispatchers.IO) { app.db.forms().countWithPrefix(prefix) }
    assertEquals("the kept edit is still there", 1, kept)
  }

  @Test
  fun keepingLeavesTheCopyAlone() {
    tapRemove()
    flow.tap("collection.remove.keep")
    flow.waitFor(what = "the dialog to close") { !flow.hasTag("collection.remove.dialog") }
    assertTrue(flow.isDownloaded())
    assertTrue(features() > 0)
  }

  private fun queueRow(status: String) = QueueEntity(
    id = UUID.randomUUID().toString(),
    collectionId = collectionId,
    op = "insert",
    dataLayerId = flow.ids.DATA_LAYER,
    layerKey = "points",
    globalId = UUID.randomUUID().toString(),
    geometryJson = """{"type":"Point","coordinates":[-122.4,37.77]}""",
    propertiesJson = "{}",
    queuedAt = Instant.now().toString(),
    schemaHash = "fixture",
    syncStatus = status,
    failureJson = null,
    lastAttemptAt = null,
    retryCount = null,
    ownerUserId = FixtureTokens.SUBJECT,
    portal = scope.portal,
  )

  private fun confirmEverything() {
    tapRemove()
    flow.tap("collection.remove.confirm")
    flow.tap("collection.remove.confirm")
  }

  private fun assertRefusedBecauseASendIsRunning() {
    flow.waitFor(what = "the refusal") {
      compose.onAllNodesWithText("A send is in progress", substring = true).fetchSemanticsNodes().isNotEmpty()
    }
    assertTrue("nothing was deleted", flow.isDownloaded())
    assertTrue(features() > 0)
  }

  @Test
  fun aRowBeingSentRightNowStopsTheRemovalAndNothingIsDeleted() {
    runBlocking(Dispatchers.IO) { app.db.queue().upsert(queueRow("syncing")) }
    confirmEverything()
    assertRefusedBecauseASendIsRunning()
    assertEquals(1, queue().size)
  }

  @Test
  fun aPhotoBeingUploadedRightNowStopsTheRemovalAndNothingIsDeleted() {
    val id = UUID.randomUUID().toString()
    runBlocking(Dispatchers.IO) {
      app.db.blobs().upsert(
        BlobEntity(
          id = id,
          collectionId = collectionId,
          dataLayerId = flow.ids.DATA_LAYER,
          layerKey = "points",
          globalId = "feat-point-1",
          fieldKey = null,
          fileName = "photo.jpg",
          mimeType = "image/jpeg",
          sizeBytes = 10,
          filePath = "/nonexistent/photo.jpg",
          capturedAt = Instant.now().toString(),
          ownerUserId = FixtureTokens.SUBJECT,
          portal = scope.portal,
          state = BlobStates.UPLOADING,
          retryCount = 0,
          lastAttemptAt = null,
          storageKey = null,
          storageUrl = null,
          failureJson = null,
        ),
      )
    }
    confirmEverything()
    assertRefusedBecauseASendIsRunning()
    assertTrue(runBlocking(Dispatchers.IO) { app.db.blobs().get(id) } != null)
  }

  @Test
  fun unsentEditsAreCountedAndAskedAboutAgainBeforeTheyAreLost() {
    runBlocking(Dispatchers.IO) {
      app.db.queue().upsert(
        QueueEntity(
          id = UUID.randomUUID().toString(),
          collectionId = collectionId,
          op = "insert",
          dataLayerId = flow.ids.DATA_LAYER,
          layerKey = "points",
          globalId = UUID.randomUUID().toString(),
          geometryJson = """{"type":"Point","coordinates":[-122.4,37.77]}""",
          propertiesJson = "{}",
          queuedAt = Instant.now().toString(),
          schemaHash = "fixture",
          syncStatus = "failed",
          failureJson = null,
          lastAttemptAt = null,
          retryCount = null,
          ownerUserId = FixtureTokens.SUBJECT,
          portal = scope.portal,
        ),
      )
    }
    tapRemove()
    flow.waitForTag("collection.remove.unsent")

    // First confirmation moves on to the sharper one; nothing is deleted yet.
    flow.tap("collection.remove.confirm")
    flow.waitFor(what = "the second question") { !flow.hasTag("collection.remove.unsent") }
    assertTrue(flow.isDownloaded())
    assertEquals(1, queue().size)

    // Keep at the second step still leaves everything.
    flow.tap("collection.remove.keep")
    flow.waitFor(what = "the dialog to close") { !flow.hasTag("collection.remove.dialog") }
    assertTrue(flow.isDownloaded())
    assertEquals(1, queue().size)

    // Both confirmations: the copy and the unsent edit go.
    tapRemove()
    flow.tap("collection.remove.confirm")
    flow.tap("collection.remove.confirm")
    flow.waitFor(what = "the copy to go") { !flow.isDownloaded() }
    assertTrue(queue().isEmpty())
  }
}
