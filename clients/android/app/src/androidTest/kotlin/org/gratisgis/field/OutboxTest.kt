// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollToNode
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.testing.WorkManagerTestInitHelper
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.sync.DrainScheduler
import org.gratisgis.field.feature.sync.DrainWorker
import org.gratisgis.field.feature.sync.EnqueueResult
import org.gratisgis.field.feature.sync.FeatureEdit
import org.gratisgis.field.feature.sync.FeatureQueue
import org.gratisgis.field.feature.sync.SendMode
import androidx.work.WorkInfo
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.UUID

/**
 * The Outbox (design 3a) and the background drain against the fixture
 * portal: the four row states, rows draining with no screen open,
 * waiting for a connection, a conflict and its Re-apply, and Discard.
 */
@RunWith(AndroidJUnit4::class)
class OutboxTest {

  @get:Rule
  val compose = createEmptyComposeRule()

  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  private var scenario: ActivityScenario<MainActivity>? = null

  @Before
  fun initWorkManager() {
    WorkManagerTestInitHelper.initializeTestWorkManager(
      app,
      Configuration.Builder().setExecutor(SynchronousExecutor()).build(),
    )
  }

  @After
  fun tearDown() {
    app.connectivity.setOverride(null)
    scenario?.close()
    app.discardHooks.clear()
    runCatching { WorkManager.getInstance(app).cancelAllWork().result.get() }
    app.backgroundDrainEnabled = true
    app.settings.sendMinutes = SendMode.IMMEDIATE
    app.lastCapture.value = null
  }

  private fun waitForTag(tag: String, timeoutMs: Long = 20_000) {
    compose.waitUntil(timeoutMs) { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }
  }

  private fun waitForNoTag(tag: String, timeoutMs: Long = 20_000) {
    compose.waitUntil(timeoutMs) { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isEmpty() }
  }

  private fun waitFor(timeoutMs: Long = 20_000, condition: () -> Boolean) {
    val end = System.currentTimeMillis() + timeoutMs
    while (!condition()) {
      check(System.currentTimeMillis() < end) { "Timed out waiting for the condition" }
      Thread.sleep(100)
    }
  }

  private fun queued(): List<QueueEntity> =
    runBlocking(Dispatchers.IO) {
      val db = app.db
      db.queue().queuedCollectionIds().flatMap { db.queue().forCollection(it) }
    }

  private fun row(
    id: String,
    status: String,
    op: String = "update",
    failure: String? = null,
    conflict: String? = null,
    globalId: String = UUID.randomUUID().toString(),
    properties: JsonObject = buildJsonObject { put("name", JsonPrimitive("Mine")) },
    queuedAt: String = "2026-12-01T10:00:00Z",
  ): QueueEntity {
    val scope = checkNotNull(app.outboxEnvironment.accountScope()) { "not signed in" }
    return QueueEntity(
      id = id,
      collectionId = FixturePortal.Ids.COLLECTION,
      op = op,
      dataLayerId = FixturePortal.Ids.DATA_LAYER,
      layerKey = "points",
      globalId = globalId,
      geometryJson = null,
      propertiesJson = properties.toString(),
      queuedAt = queuedAt,
      schemaHash = "fixture",
      syncStatus = status,
      failureJson = failure,
      lastAttemptAt = null,
      retryCount = null,
      ownerUserId = scope.userId,
      baseObservationId = if (op == "insert") null else "obs-old",
      conflictCurrentJson = conflict,
      portal = scope.portal,
    )
  }

  @Test
  fun everySavedEditIsAlsoRememberedForTheRecentList() {
    fun remembered() = runBlocking(Dispatchers.IO) {
      app.db.submissions().observeSince(FixturePortal.Ids.COLLECTION, "1970-01-01T00:00:00Z").first()
    }
    // The database is shared with the other tests in this class, so look at what this one adds.
    val before = remembered().map { it.id }.toSet()
    queueInserts(2)
    val added = remembered().filter { it.id !in before }
    assertEquals(2, added.size)
    assertTrue(added.all { it.op == "insert" && it.lat == 38.3 })
  }

  private fun put(vararg rows: QueueEntity) = runBlocking(Dispatchers.IO) { rows.forEach { app.db.queue().upsert(it) } }

  private fun openOutbox() {
    scenario = ActivityScenario.launch(MainActivity::class.java)
    waitForTag("collections.outbox")
    compose.onNodeWithTag("collections.outbox").performClick()
    waitForTag("screen.outbox")
  }

  /** Queue `n` inserts the way a capture screen does, through [FeatureQueue]. */
  private fun queueInserts(n: Int) = runBlocking(Dispatchers.IO) {
    val scope = checkNotNull(app.outboxEnvironment.accountScope())
    val queue = FeatureQueue(app.db, app.engine.await())
    repeat(n) { i ->
      val result = queue.enqueue(
        FeatureEdit(
          collectionId = FixturePortal.Ids.COLLECTION,
          op = "insert",
          dataLayerId = FixturePortal.Ids.DATA_LAYER,
          layerKey = "points",
          globalId = UUID.randomUUID().toString(),
          geometry = buildJsonObject {
            put("type", JsonPrimitive("Point"))
            put("coordinates", kotlinx.serialization.json.buildJsonArray {
              add(JsonPrimitive(-81.6 + i * 0.001))
              add(JsonPrimitive(38.3))
            })
          },
          properties = buildJsonObject { put("name", JsonPrimitive("Row $i")) },
          schemaHash = "fixture",
          ownerUserId = scope.userId,
          portal = scope.portal,
        ),
      )
      assertTrue(result is EnqueueResult.Queued)
    }
  }

  private fun drainWorkIds() =
    WorkManager.getInstance(app).getWorkInfosForUniqueWork(DrainScheduler.UNIQUE_NAME).get().map { it.id }

  /** Drains that are waiting or running: what the send setting decides whether to leave in WorkManager. */
  private fun activeDrains() =
    WorkManager.getInstance(app).getWorkInfosForUniqueWork(DrainScheduler.UNIQUE_NAME).get()
      .filter { it.state == WorkInfo.State.ENQUEUED || it.state == WorkInfo.State.RUNNING }

  private fun featurePosts() =
    FixtureSession.portal.requests.filter { it.method == "POST" && it.path.endsWith("/layers/points/features") }

  @Test
  fun allFourRowStatesAreShownAndCounted() {
    FixtureSession.install(signedIn = true)
    put(
      row("r-wait", "pending", queuedAt = "2026-12-01T10:03:00Z"),
      row("r-send", "syncing", queuedAt = "2026-12-01T10:02:00Z"),
      row(
        "r-fail", "rejected",
        failure = """{"code":"sync.serverRefused","params":{"serverMessage":"Species is not one of the allowed values for this layer."}}""",
        queuedAt = "2026-12-01T10:01:00Z",
      ),
      row(
        "r-conf", "rejected",
        failure = """{"code":"sync.conflict","params":{"serverMessage":"This feature changed on the server."}}""",
        conflict = """{"type":"Feature","properties":{"name":"Theirs","_observation_id":"obs-theirs"}}""",
        queuedAt = "2026-12-01T10:00:00Z",
      ),
    )
    openOutbox()

    // The emulator screen is small, so a long list composes only what is
    // on screen: scroll to each state in turn.
    waitForTag("outbox.list")
    // The rows arrive a moment after the screen does, so wait for the sentence rather than read it at once.
    waitFor { runCatching { compose.onNodeWithTag("outbox.summary").assertTextContains("4 records", substring = true) }.isSuccess }
    val list = compose.onNodeWithTag("outbox.list")
    for (status in listOf("Conflict", "Failed", "Sending", "Waiting")) {
      list.performScrollToNode(hasTestTag("outbox.status.$status"))
      waitForTag("outbox.status.$status")
    }
    compose.waitForIdle()
    Screenshots.captureScreen("outbox-four-states-bottom")
    list.performScrollToNode(hasTestTag("outbox.status.Failed"))
    compose.onNodeWithText("Species is not one of the allowed values for this layer.").assertIsDisplayed()
    list.performScrollToNode(hasTestTag("outbox.status.Conflict"))
    compose.waitForIdle()
    Screenshots.captureScreen("outbox-four-states-top")
    // On the Collections list, the Outbox button's badge counts everything not yet sent.
    compose.onNodeWithTag("nav.back").performClick()
    compose.waitUntil(20_000) { compose.onAllNodesWithTag("badge.outbox", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
    assertTrue(compose.onAllNodesWithText("4", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty())
  }

  @Test
  fun sendAllSaysWhyItIsOffWhenThereIsNoConnection() {
    FixtureSession.install(signedIn = true)
    app.connectivity.setOverride(false)
    queueInserts(2)
    openOutbox()
    waitFor { runCatching { compose.onNodeWithTag("outbox.why_not").assertTextContains("No connection", substring = true) }.isSuccess }
    compose.onNodeWithTag("outbox.syncNow").assertIsNotEnabled()
    app.connectivity.setOverride(true)
    waitForNoTag("outbox.why_not")
  }

  @Test
  fun queuedRowsDrainInTheBackgroundWithNoScreenOpen() {
    FixtureSession.install(signedIn = true, backgroundDrain = true)
    queueInserts(3)
    assertEquals(3, queued().size)

    // Queuing scheduled one unique drain. With no connection (its
    // network constraint unmet) the rows wait and nothing is sent.
    waitFor { drainWorkIds().isNotEmpty() }
    Thread.sleep(1_000)
    assertEquals(3, queued().size)
    assertEquals(0, featurePosts().size)

    // The connection comes back: WorkManager runs it, no activity needed.
    val driver = WorkManagerTestInitHelper.getTestDriver(app)!!
    driver.setAllConstraintsMet(drainWorkIds().first())
    waitFor { queued().isEmpty() }
    assertEquals(3, featurePosts().size)
  }

  @Test
  fun manualSendingLeavesNoDrainAndKeepsTheRowsQueued() {
    FixtureSession.install(signedIn = true, backgroundDrain = true)
    app.settings.sendMinutes = SendMode.MANUAL
    queueInserts(2)
    Thread.sleep(1_500)
    assertEquals(2, queued().size)
    assertTrue("manual mode must not leave a drain waiting", activeDrains().isEmpty())
  }

  @Test
  fun switchingFromManualToRightAwayStartsAnUndelayedDrain() {
    FixtureSession.install(signedIn = true, backgroundDrain = true)
    app.settings.sendMinutes = SendMode.MANUAL
    queueInserts(1)
    Thread.sleep(1_000)
    assertTrue(activeDrains().isEmpty())

    app.settings.sendMinutes = SendMode.IMMEDIATE
    waitFor { activeDrains().any { it.initialDelayMillis == 0L } }
    assertEquals(1, queued().size)
  }

  @Test
  fun rightAwayWaitsOutTheUndoWindowAfterASave() {
    FixtureSession.install(signedIn = true, backgroundDrain = true)
    app.lastCapture.value = FieldApplication.LastCapture("c", "d", "points", "g")
    queueInserts(1)
    waitFor { activeDrains().isNotEmpty() }
    val delay = activeDrains().first().initialDelayMillis
    assertTrue("held for the undo window, got $delay ms", delay in 1_000L..FieldApplication.LastCapture.WINDOW_MS)
    assertEquals(1, queued().size)
  }

  @Test
  fun anIntervalHoldsTheDrainBackByThatManyMinutes() {
    FixtureSession.install(signedIn = true, backgroundDrain = true)
    app.settings.sendMinutes = 15
    queueInserts(1)
    waitFor { activeDrains().isNotEmpty() }
    assertTrue(activeDrains().all { it.initialDelayMillis == 15 * 60_000L })
    assertEquals(1, queued().size)
  }

  @Test
  fun anUnreachablePortalLeavesRowsWaitingAndWorkerRetries() {
    FixtureSession.install(signedIn = true, backgroundDrain = true)
    queueInserts(2)

    FixtureSession.portal.networkDown = true
    val worker = TestListenableWorkerBuilder.from(app, DrainWorker::class.java).build()
    assertEquals(ListenableWorker.Result.retry(), runBlocking { worker.doWork() })
    assertEquals(2, queued().size)
    assertTrue(queued().all { it.syncStatus == "pending" })

    FixtureSession.portal.networkDown = false
    assertEquals(ListenableWorker.Result.success(), runBlocking { worker.doWork() })
    assertTrue(queued().isEmpty())
  }

  @Test
  fun aConflictShowsBothVersionsAndReapplyClearsIt() {
    FixtureSession.install(signedIn = true)
    val gid = UUID.randomUUID().toString()
    val theirs = """{"type":"Feature","properties":{"name":"Theirs","_global_id":"$gid","_observation_id":"obs-theirs"}}"""
    FixtureSession.portal.conflictNext(gid, theirs)
    FixtureSession.portal.setLiveFeature(gid, theirs)
    put(row("r-conf", "pending", globalId = gid))
    openOutbox()

    compose.onNodeWithTag("outbox.syncNow").performClick()
    waitForTag("outbox.status.Conflict")
    waitForTag("outbox.versions.r-conf")
    compose.onNodeWithText("name: Mine").assertIsDisplayed()
    compose.onNodeWithText("name: Theirs").assertIsDisplayed()
    compose.waitForIdle()
    Screenshots.captureScreen("outbox-conflict")

    compose.onNodeWithTag("outbox.reapply.r-conf").performClick()
    waitForTag("outbox.reapply.dialog")
    compose.onNodeWithTag("outbox.reapply.confirm").performClick()
    waitForNoTag("outbox.row.r-conf")

    val patch = FixtureSession.portal.requests.last { it.method == "PATCH" && it.path.endsWith("/features/$gid") }
    assertTrue("re-apply sends the live head as its guard", patch.body.orEmpty().contains("obs-theirs"))
    assertTrue(queued().isEmpty())
  }

  @Test
  fun discardTakesTwoTapsThenRemovesTheRowAndRunsTheCleanupHooks() {
    FixtureSession.install(signedIn = true)
    val discarded = mutableListOf<String>()
    app.discardHooks.add { discarded += it.id }
    val failed = row("r-fail", "rejected", failure = """{"code":"sync.serverRefused","params":{"serverMessage":"Not allowed."}}""")
    put(failed)
    // The recent list remembers the save; a discarded one must not stay there as "sent".
    val remembered = org.gratisgis.field.core.database.SubmissionEntity.idOf(failed.collectionId, failed.dataLayerId, failed.layerKey, failed.globalId)
    runBlocking(Dispatchers.IO) {
      app.db.submissions().upsert(
        org.gratisgis.field.core.database.SubmissionEntity(
          remembered, failed.collectionId, failed.dataLayerId, failed.layerKey, failed.globalId, "update", "2026-12-04T10:00:00Z",
          ownerUserId = failed.ownerUserId, portal = failed.portal,
        ),
      )
    }
    openOutbox()

    waitForTag("outbox.row.r-fail")
    compose.onNodeWithTag("outbox.discard.r-fail").performClick()
    compose.onNodeWithText("Tap again to discard").assertIsDisplayed()
    assertEquals(1, queued().size)

    compose.onNodeWithTag("outbox.discard.r-fail").performClick()
    waitForNoTag("outbox.row.r-fail")
    assertTrue(queued().isEmpty())
    assertEquals(listOf("r-fail"), discarded)
    assertEquals(null, runBlocking(Dispatchers.IO) { app.db.submissions().get(remembered) })
    compose.waitForIdle()
    Screenshots.captureScreen("outbox-empty")
  }

  @Test
  fun aRefusedPhotoIsListedCountedAndCanBeDiscarded() {
    FixtureSession.install(signedIn = true)
    val id = UUID.randomUUID().toString()
    val account = org.gratisgis.field.core.database.AccountScope(
      org.gratisgis.field.core.testing.FixtureTokens.SUBJECT,
      org.gratisgis.field.core.database.AccountScope.portalKey("${FixtureSession.portal.baseUrl}/api"),
    )
    // Inside the blob folder, as a real one is: the store never follows a path outside it.
    val file = app.blobStore.newFile(account, id).also { it.writeBytes(ByteArray(64)) }
    runBlocking(Dispatchers.IO) {
      app.db.blobs().upsert(
        org.gratisgis.field.core.database.BlobEntity(
          id = id,
          collectionId = FixturePortal.Ids.COLLECTION,
          dataLayerId = FixturePortal.Ids.DATA_LAYER,
          layerKey = "points",
          globalId = "feat-point-1",
          fieldKey = null,
          fileName = "refused.jpg",
          mimeType = "image/jpeg",
          sizeBytes = file.length(),
          filePath = file.absolutePath,
          capturedAt = "2026-12-05T10:00:00Z",
          ownerUserId = org.gratisgis.field.core.testing.FixtureTokens.SUBJECT,
          portal = org.gratisgis.field.core.database.AccountScope.portalKey("${FixtureSession.portal.baseUrl}/api"),
          state = org.gratisgis.field.core.database.BlobStates.REJECTED,
          retryCount = 1,
          lastAttemptAt = "2026-12-05T10:01:00Z",
          storageKey = null,
          storageUrl = null,
          failureJson = """{"code":"sync.serverRefused","params":{"serverMessage":"Attachments are off."}}""",
          storedAt = null,
        ),
      )
    }
    openOutbox()

    waitForTag("outbox.photo.$id")
    compose.onNodeWithTag("outbox.photo.reason.$id").assertTextContains("Attachments are off.", substring = true)
    assertTrue("the summary does not say everything was sent", compose.onAllNodesWithText("Everything on this device has been sent.").fetchSemanticsNodes().isEmpty())
    compose.onNodeWithTag("outbox.photo.discard.$id").performClick()
    compose.onNodeWithTag("outbox.photo.discard.$id").performClick()
    waitForNoTag("outbox.photo.$id")
    assertTrue(runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty())
    assertTrue(!file.exists())
  }
}
