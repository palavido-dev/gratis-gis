// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.work.Configuration
import androidx.work.ListenableWorker
import androidx.work.WorkManager
import androidx.work.testing.SynchronousExecutor
import androidx.work.testing.TestListenableWorkerBuilder
import androidx.work.testing.WorkManagerTestInitHelper
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.core.database.CollectionEntity
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.feature.sync.DrainEnvironment
import org.gratisgis.field.feature.sync.DrainHost
import org.gratisgis.field.feature.sync.DrainWorker
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The background drain tells the portal what is still waiting on the
 * device (`POST /api/field/queue-manifest`), metadata only, best effort.
 */
@RunWith(AndroidJUnit4::class)
class QueueManifestBeaconTest {

  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  private val ids = FixturePortal.Ids

  private var appDrainEnvironment: DrainEnvironment? = null

  @Before
  fun initWorkManager() {
    WorkManagerTestInitHelper.initializeTestWorkManager(
      app,
      Configuration.Builder().setExecutor(SynchronousExecutor()).build(),
    )
    appDrainEnvironment = DrainHost.environment
  }

  @After
  fun tearDown() {
    runCatching { WorkManager.getInstance(app).cancelAllWork().result.get() }
    DrainHost.environment = appDrainEnvironment
    app.backgroundDrainEnabled = true
  }

  private fun signedInWithCollection() {
    // The app's own scheduler must not see the rows: it would start a second drain on them while this test's
    // worker runs, the worker would find the row claimed, and a drain that left a row behind answers "retry".
    // So the app's drain stays off and this test hands its worker the same environment directly.
    FixtureSession.install(signedIn = true, backgroundDrain = false)
    DrainHost.environment = DrainEnvironment { app.drainContext() }
    val scope = checkNotNull(app.outboxEnvironment.accountScope())
    runBlocking(Dispatchers.IO) {
      app.db.collections().upsert(
        CollectionEntity(ids.COLLECTION, FixtureSession.portal.collectionTitle, ids.MAP, "{}", "2026-12-01T10:00:00Z", scope.userId, scope.portal),
      )
    }
  }

  private fun queueRow(id: String, status: String, failure: String? = null) {
    val scope = checkNotNull(app.outboxEnvironment.accountScope())
    runBlocking(Dispatchers.IO) {
      app.db.queue().upsert(
        QueueEntity(
          id = id, collectionId = ids.COLLECTION, op = "update", dataLayerId = ids.DATA_LAYER, layerKey = "points",
          globalId = "gid-$id", geometryJson = null, propertiesJson = """{"name":"Private value"}""",
          queuedAt = "2026-12-01T10:00:00Z", schemaHash = "fixture", syncStatus = status, failureJson = failure,
          lastAttemptAt = null, retryCount = 2, ownerUserId = scope.userId, baseObservationId = "obs-old", portal = scope.portal,
        ),
      )
    }
  }

  private fun runWorker(): ListenableWorker.Result {
    val worker = TestListenableWorkerBuilder.from(app, DrainWorker::class.java).build()
    return runBlocking { worker.doWork() }
  }

  private fun manifestPosts() =
    FixtureSession.portal.requests.filter { it.method == "POST" && it.path == "/api/field/queue-manifest" }

  @Test
  fun theWorkerPostsTheManifestOfWhatIsStillWaiting() {
    signedInWithCollection()
    queueRow(
      "r-refused", "rejected",
      failure = """{"code":"sync.serverRefused","params":{"serverMessage":"Species is not allowed."}}""",
    )

    assertEquals(ListenableWorker.Result.success(), runWorker())

    val posts = manifestPosts()
    assertEquals(1, posts.size)
    assertNotNull("the beacon is sent as the signed-in user", posts.single().authorization)
    val body = Json.parseToJsonElement(checkNotNull(posts.single().body)).jsonObject
    assertTrue(body.getValue("deviceFingerprint").jsonPrimitive.content.length >= 8)
    val entry = body.getValue("manifest").jsonArray.single().jsonObject
    assertEquals(ids.COLLECTION, entry.getValue("dataCollectionId").jsonPrimitive.content)
    val rec = entry.getValue("queuedRecords").jsonArray.single().jsonObject
    assertEquals("r-refused", rec.getValue("id").jsonPrimitive.content)
    assertEquals("rejected", rec.getValue("status").jsonPrimitive.content)
    assertEquals("sync.serverRefused", rec.getValue("lastError").jsonObject.getValue("code").jsonPrimitive.content)
    // Metadata only: nothing the person typed leaves the device in this beacon.
    assertFalse(posts.single().body!!.contains("Private value"))
  }

  @Test
  fun aQueueThatJustEmptiedIsReportedAsEmpty() {
    signedInWithCollection()
    queueRow("r-pending", "pending")

    assertEquals(ListenableWorker.Result.success(), runWorker())

    val entry = Json.parseToJsonElement(checkNotNull(manifestPosts().single().body)).jsonObject
      .getValue("manifest").jsonArray.single().jsonObject
    assertTrue(entry.getValue("queuedRecords").jsonArray.isEmpty())
  }

  @Test
  fun aRefusedBeaconNeverFailsTheDrain() {
    signedInWithCollection()
    queueRow("r-pending", "pending")
    FixtureSession.portal.failNext("/field/queue-manifest", 500)

    assertEquals(ListenableWorker.Result.success(), runWorker())
    assertEquals(1, manifestPosts().size)
    assertTrue(runBlocking(Dispatchers.IO) { app.db.queue().forCollection(ids.COLLECTION) }.isEmpty())
  }
}
