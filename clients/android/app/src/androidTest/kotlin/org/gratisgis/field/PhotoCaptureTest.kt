// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.Manifest
import android.graphics.BitmapFactory
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.core.testing.FixtureTokens
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.sync.QueueDrain
import org.gratisgis.field.feature.sync.SyncResult
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.time.Instant
import java.util.UUID

/**
 * Photos end to end against the fixture portal (brief A1): the camera
 * saves a photo, and the drain uploads captured files after their
 * feature has landed.
 */
@RunWith(AndroidJUnit4::class)
class PhotoCaptureTest {

  @get:Rule
  val compose = createEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  private val portal get() = FixtureSession.portal
  private val scope get() = AccountScope(FixtureTokens.SUBJECT, AccountScope.portalKey("${portal.baseUrl}/api"))

  @Before
  fun grantCamera() {
    val instrumentation = InstrumentationRegistry.getInstrumentation()
    instrumentation.uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.CAMERA)
  }

  @After
  fun tearDown() {
    scenario?.close()
  }

  private fun waitFor(timeoutMs: Long = 30_000, what: String = "condition", condition: () -> Boolean) {
    try {
      compose.waitUntil(timeoutMs, condition)
    } catch (e: Throwable) {
      throw AssertionError("timed out waiting for $what", e)
    }
  }

  private fun hasTag(tag: String) = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()

  @Test
  fun theCameraSavesAPhotoToPrivateStorageAndShowsItsThumbnail() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    waitFor(what = "map tab") { hasTag("tab.map") }
    compose.onNodeWithTag("tab.map").performClick()
    waitFor(what = "map screen") { hasTag("screen.map") }
    compose.onNodeWithTag("shortcut.camera").performClick()
    waitFor(what = "camera screen") { hasTag("screen.camera") }

    // The shutter is enabled once the preview is bound to the emulator's virtual camera.
    waitFor(what = "shutter enabled") {
      compose.onAllNodes(hasTestTag("camera.shutter") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
    }
    Screenshots.captureScreen("camera-preview")
    compose.onNodeWithTag("camera.shutter").performClick()
    waitFor(what = "thumbnail") { hasTag("camera.thumb.0") }
    Screenshots.captureScreen("camera-after-capture")

    val rows = runBlocking(Dispatchers.IO) { app.db.blobs().all() }
    assertEquals(1, rows.size)
    val row = rows.single()
    val file = java.io.File(row.filePath)
    assertTrue("photo file should exist", file.isFile && file.length() > 0)
    assertTrue("photo is in private storage", file.path.startsWith(java.io.File(app.filesDir, "blobs").path))
    assertEquals("image/jpeg", row.mimeType)
    assertEquals("held until the form is submitted", BlobStates.HELD, row.state)
    assertEquals(file.length(), row.sizeBytes)
    assertEquals("debug-photo", row.fieldKey)
    assertEquals(FixtureTokens.SUBJECT, row.ownerUserId)
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(file.path, bounds)
    assertTrue("decodes as an image", bounds.outWidth > 0 && bounds.outHeight > 0)
    assertTrue("longest edge is capped", maxOf(bounds.outWidth, bounds.outHeight) <= 2048)

    // Delete removes the row and the file.
    compose.onNodeWithTag("camera.delete.0").performClick()
    waitFor(what = "thumbnail gone") { !hasTag("camera.thumb.0") }
    waitFor(what = "row gone") { runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty() }
    assertFalse(file.exists())
  }

  @Test
  fun aQueuedFeatureWithTwoPhotosDrainsInOrderAndTheFilesGo() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedInsert(globalId)
    val files = listOf(seedBlob(globalId, "one"), seedBlob(globalId, "two"))

    val result = drain()

    assertEquals(1, result.synced)
    assertEquals(2, result.blobsUploaded)
    assertEquals(0, result.blobsRemaining)
    val steps = portal.requests
      .filter { it.path.endsWith("/features") || "presign-upload" in it.path || "/storage/upload/" in it.path || it.path.endsWith("/attachments") }
      .map { it.method to it.path.substringAfterLast('/').let { last -> if (last.all(Char::isDigit)) "upload" else last } }
    assertEquals(
      listOf(
        "POST" to "features",
        "POST" to "presign-upload", "PUT" to "upload", "POST" to "attachments",
        "POST" to "presign-upload", "PUT" to "upload", "POST" to "attachments",
      ),
      steps,
    )
    for (put in portal.requests.filter { it.method == "PUT" }) {
      assertNull("a presigned PUT must carry no Authorization header", put.authorization)
    }
    assertTrue(
      "the portal calls carry the session token",
      portal.requests.filter { "presign-upload" in it.path || it.path.endsWith("/attachments") }.all { it.authorization != null },
    )
    for (file in files) assertFalse("uploaded file is deleted", file.exists())
    assertTrue(runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty())
  }

  @Test
  fun aFailedRegistrationKeepsTheFileAndTheRetryDoesNotUploadItAgain() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    // The feature is already on the server: nothing queued, one photo waiting.
    val file = seedBlob(globalId, "solo")
    portal.failNext("/attachments", 500)

    val first = drain()
    assertEquals(0, first.blobsUploaded)
    assertEquals(1, first.blobsRemaining)
    assertTrue("the file is kept until the server has it", file.isFile)
    val kept = runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single()
    assertEquals(BlobStates.FAILED, kept.state)
    assertEquals(1, kept.retryCount)
    assertTrue("the bytes are already in storage", kept.storageKey != null)

    // An automatic drain right after a failure waits out the engine's retry ladder.
    val automatic = drain(manual = false)
    assertEquals(0, automatic.blobsUploaded)
    assertEquals("not tried again yet", 1, portal.requestsTo("/attachments").size)

    val second = drain()
    assertEquals(1, second.blobsUploaded)
    assertEquals(0, second.blobsRemaining)
    assertFalse(file.exists())
    assertEquals("the bytes were sent once", 1, portal.requestsTo("presign-upload").size)
    assertEquals("registered twice, the first refused", 2, portal.requestsTo("/attachments").size)
    assertTrue(runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty())
  }

  @Test
  fun aPhotoWaitsWhileItsFeatureIsStillQueuedAsAnInsertThatCannotBeSent() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedInsert(globalId)
    val file = seedBlob(globalId, "waiting")
    portal.failNext("/features", 500, method = "POST")

    val result = drain()

    assertEquals(0, result.blobsUploaded)
    assertEquals(1, result.blobsRemaining)
    assertTrue(file.isFile)
    assertTrue("nothing is uploaded for a feature the server does not have", portal.requestsTo("presign-upload").isEmpty())
  }

  @Test
  fun aPhotoTakenWhileTheFormIsOpenIsLeftAloneUntilTheFormIsSubmitted() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    // Captured, form still open: no queued insert yet.
    val file = seedBlob(globalId, "open-form", BlobStates.HELD)

    val during = drain()
    assertEquals(0, during.blobsUploaded)
    assertEquals(0, during.blobsRemaining)
    assertTrue(file.isFile)
    assertTrue("a held photo is never sent", portal.requestsTo("presign-upload").isEmpty())
    assertEquals(BlobStates.HELD, runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single().state)

    // Submit: the insert is queued and the photos released in one step.
    seedInsert(globalId)
    val released = runBlocking(Dispatchers.IO) {
      app.blobStore.release(scope, FixturePortal.Ids.COLLECTION, FixturePortal.Ids.DATA_LAYER, "points", globalId)
    }
    assertEquals(1, released)
    val after = drain()
    assertEquals(1, after.synced)
    assertEquals(1, after.blobsUploaded)
    assertFalse(file.exists())
  }

  private fun drain(manual: Boolean = true): SyncResult = runBlocking(Dispatchers.IO) {
    PortalClient("${portal.baseUrl}/api", app.auth, portal.engine()).use { client ->
      QueueDrain(app.db, app.engine.await(), client, app.blobStore)
        .drain(FixturePortal.Ids.COLLECTION, scope, manual = manual)
    }
  }

  private fun seedInsert(globalId: String) = runBlocking(Dispatchers.IO) {
    app.db.queue().upsert(
      QueueEntity(
        id = UUID.randomUUID().toString(),
        collectionId = FixturePortal.Ids.COLLECTION,
        op = "insert",
        dataLayerId = FixturePortal.Ids.DATA_LAYER,
        layerKey = "points",
        globalId = globalId,
        geometryJson = """{"type":"Point","coordinates":[-122.4,37.77]}""",
        propertiesJson = "{}",
        queuedAt = Instant.now().toString(),
        schemaHash = "fixture",
        syncStatus = "pending",
        failureJson = null,
        lastAttemptAt = null,
        retryCount = null,
        ownerUserId = FixtureTokens.SUBJECT,
        portal = scope.portal,
      ),
    )
  }

  private fun seedBlob(globalId: String, name: String, state: String = BlobStates.PENDING): java.io.File = runBlocking(Dispatchers.IO) {
    val id = UUID.randomUUID().toString()
    val file = app.blobStore.newFile(scope, id)
    file.writeBytes(ByteArray(2048) { (it % 251).toByte() } + name.toByteArray())
    app.blobStore.insert(
      BlobEntity(
        id = id,
        collectionId = FixturePortal.Ids.COLLECTION,
        dataLayerId = FixturePortal.Ids.DATA_LAYER,
        layerKey = "points",
        globalId = globalId,
        fieldKey = "photo",
        fileName = "$name.jpg",
        mimeType = "image/jpeg",
        sizeBytes = file.length(),
        filePath = file.absolutePath,
        capturedAt = Instant.now().toString(),
        ownerUserId = FixtureTokens.SUBJECT,
        portal = scope.portal,
        state = state,
        retryCount = 0,
        lastAttemptAt = null,
        storageKey = null,
        storageUrl = null,
        failureJson = null,
      ),
    )
    file
  }
}
