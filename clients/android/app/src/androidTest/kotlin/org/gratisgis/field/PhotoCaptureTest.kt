// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.Manifest
import android.graphics.BitmapFactory
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.unit.dp
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.assertIsFocused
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
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.core.testing.FixtureTokens
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.sync.CollectionFieldAccess
import org.gratisgis.field.feature.sync.LayerFieldAccess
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
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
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
  val compose = fieldEmptyComposeRule()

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
    app.useLocationSource(null)
    app.connectivity.setOverride(null)
  }

  private fun waitFor(timeoutMs: Long = 60_000, what: String = "condition", condition: () -> Boolean) {
    try {
      compose.waitUntil(timeoutMs, condition)
    } catch (e: Throwable) {
      throw AssertionError("timed out waiting for $what", e)
    }
  }

  private fun hasTag(tag: String) = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()

  private val formSchema = """
    {"schemaVersion":1,"id":"${FixturePortal.Ids.FORM}","title":"Photo survey",
     "questions":[
      {"id":"name","type":"text","label":"Name"},
      {"id":"photo","type":"photo","label":"Photo"}
     ]}
  """.trimIndent()

  private val flow by lazy { FieldFlow(compose) }

  /** Sign in, take the fixture collection offline, swap in a form with a photo question, place a point. */
  private fun openPhotoForm(schema: String = formSchema, attachmentsEnabled: Boolean = true) {
    FixtureSession.install(signedIn = true)
    flow.useManualLocation()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    flow.bindForm(schema)
    if (!attachmentsEnabled) runBlocking(Dispatchers.IO) {
      val rows = app.db.layers().forCollection(FixturePortal.Ids.COLLECTION)
      app.db.layers().upsertAll(rows.map { it.copy(attachmentsEnabled = false) })
    }
    // Offline for the map only: the drain below needs the portal.
    app.connectivity.setOverride(false)
    flow.openOnMap()
    flow.placePointAtCrosshair()
    waitFor(what = "form") { hasTag("form.submit") }
  }

  /** Holds the next camera save open until [release] is completed; [entered] says the save has started. */
  private class HeldSave {
    val entered = kotlinx.coroutines.CompletableDeferred<Unit>()
    val release = kotlinx.coroutines.CompletableDeferred<Unit>()
    fun install() {
      org.gratisgis.field.feature.camera.CameraTestHooks.beforeSave = {
        entered.complete(Unit)
        release.await()
      }
    }
  }

  private fun openCameraAndShoot(held: HeldSave) {
    compose.onNodeWithTag("form.photo.add.photo").performScrollTo().performClick()
    waitFor(what = "camera screen") { hasTag("screen.camera") }
    waitFor(what = "shutter enabled") {
      compose.onAllNodes(hasTestTag("camera.shutter") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
    }
    held.install()
    compose.onNodeWithTag("camera.shutter").performClick()
    waitFor(what = "the save to start") { held.entered.isCompleted }
  }

  @After
  fun clearHook() {
    org.gratisgis.field.feature.camera.CameraTestHooks.beforeSave = null
  }

  @Test
  fun aPhotoStillSavingWhenTheCameraIsLeftAndTheScreenRecreatedReachesTheFormOnce() {
    openPhotoForm()
    val held = HeldSave()
    openCameraAndShoot(held)

    // The capture is over and the save is held open: the person leaves, and the phone is turned.
    compose.onNodeWithTag("camera.done").performClick()
    waitFor(what = "the form again") { hasTag("form.submit") && !hasTag("screen.camera") }
    scenario?.recreate()
    held.release.complete(Unit)

    waitFor(what = "the photo row") { runBlocking(Dispatchers.IO) { app.db.blobs().all() }.size == 1 }
    val id = runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single().id
    waitFor(what = "the photo in the form") { hasTag("form.photo.photo.$id") }
    assertEquals(1, compose.onAllNodes(hasTestTag("form.photo.photo.$id")).fetchSemanticsNodes().size)
    assertEquals(1, runBlocking(Dispatchers.IO) { app.db.blobs().all() }.size)
  }

  private fun blobs() = runBlocking(Dispatchers.IO) { app.db.blobs().all() }

  @Test
  fun thePhotoQuestionTakesTheFocusBackWhenTheCameraCloses() {
    openPhotoForm()
    compose.onNodeWithTag("form.photo.add.photo").performScrollTo().performClick()
    waitFor(what = "camera screen") { hasTag("screen.camera") }
    compose.onNodeWithTag("camera.done").performClick()
    waitFor(what = "the form again") { hasTag("form.submit") && !hasTag("screen.camera") }
    waitFor(what = "the question to hold the focus again") {
      runCatching { compose.onNodeWithTag("form.q.photo").assertIsFocused() }.isSuccess
    }
  }

  @Test
  fun submitPressedWhileTheSaveIsHeldWaitsAndSendsTheRecordWithItsPhoto() {
    openPhotoForm()
    val held = HeldSave()
    openCameraAndShoot(held)
    compose.onNodeWithTag("camera.done").performClick()
    waitFor(what = "the form again") { hasTag("form.submit") && !hasTag("screen.camera") }

    compose.onNodeWithTag("form.submit").performClick()
    // Nothing is queued while the photo is still being saved.
    Thread.sleep(1_500)
    assertTrue("the record waits for the photo", runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION) }.isEmpty())
    held.release.complete(Unit)

    waitFor(what = "record queued") {
      runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION) }.isNotEmpty()
    }
    val row = blobs().single()
    assertEquals("released with the record", BlobStates.PENDING, row.state)
    assertEquals("one record", 1, runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION) }.size)
  }

  @Test
  fun leavingTheFormDuringAHeldSaveKeepsThePhotoInTheDraft() {
    openPhotoForm()
    val held = HeldSave()
    openCameraAndShoot(held)
    compose.onNodeWithTag("camera.done").performClick()
    waitFor(what = "the form again") { hasTag("form.submit") && !hasTag("screen.camera") }

    compose.onNodeWithTag("form.back").performClick()
    Thread.sleep(1_000)
    assertTrue("the form waits for the photo", hasTag("capture.form"))
    held.release.complete(Unit)
    waitFor(what = "the form to close") { !hasTag("capture.form") }

    val photo = blobs().single()
    val draft = runBlocking(Dispatchers.IO) { app.db.drafts().all() }.single()
    assertTrue("the draft names the photo", draft.responseJson.contains(photo.id))
    assertEquals(draft.id, photo.globalId)
  }

  @Test
  fun aSaveThatTakesLongerThanTheWaitGivesTheMessageAndWritesNothingElsewhere() {
    openPhotoForm()
    val held = HeldSave()
    openCameraAndShoot(held)
    compose.onNodeWithTag("camera.done").performClick()
    waitFor(what = "the form again") { hasTag("form.submit") && !hasTag("screen.camera") }

    // The form gives up waiting after ten seconds and goes on without the photo.
    compose.onNodeWithTag("form.back").performClick()
    waitFor(timeoutMs = 30_000, what = "the form to close after the wait") { !hasTag("capture.form") }
    val draft = runBlocking(Dispatchers.IO) { app.db.drafts().all() }.single()
    held.release.complete(Unit)

    waitFor(what = "the late photo to be removed") { blobs().isEmpty() }
    assertEquals("the draft is as it was", draft.responseJson, runBlocking(Dispatchers.IO) { app.db.drafts().get(draft.id) }!!.responseJson)
    assertTrue("the app-wide list holds nothing", app.photoResults.photos.value.values.all { it.isEmpty() })
    assertTrue("nothing was queued", runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION) }.isEmpty())
  }

  @Test
  fun aPhotoTakenInTheFormIsHeldThenUploadedWithTheRecordInTheWebsShape() {
    openPhotoForm()

    // The photo question opens the camera.
    compose.onNodeWithTag("form.photo.add.photo").performScrollTo().performClick()
    waitFor(what = "camera screen") { hasTag("screen.camera") }
    // The shutter is enabled once the preview is bound to the emulator's virtual camera.
    waitFor(what = "shutter enabled") {
      compose.onAllNodes(hasTestTag("camera.shutter") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
    }
    Screenshots.captureScreen("camera-preview")
    flow.shoot("camera.thumb.0")
    Screenshots.captureScreen("camera-after-capture")

    val row = runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single()
    val file = java.io.File(row.filePath)
    assertTrue("photo file should exist", file.isFile && file.length() > 0)
    assertTrue("photo is in private storage", file.path.startsWith(java.io.File(app.filesDir, "blobs").path))
    assertEquals("image/jpeg", row.mimeType)
    assertEquals("held until the form is submitted", BlobStates.HELD, row.state)
    assertEquals(file.length(), row.sizeBytes)
    assertEquals("photo", row.fieldKey)
    assertEquals(FixtureTokens.SUBJECT, row.ownerUserId)
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(file.path, bounds)
    assertTrue("decodes as an image", bounds.outWidth > 0 && bounds.outHeight > 0)
    assertTrue("longest edge is capped", maxOf(bounds.outWidth, bounds.outHeight) <= 2048)

    // Back in the form, the question shows the photo.
    compose.onNodeWithTag("camera.done").performClick()
    waitFor(what = "form again") { hasTag("form.submit") }
    waitFor(what = "photo in the form") { hasTag("form.photo.photo.${row.id}") }

    // A drain now (a background one, or Sync now on another collection) must not touch it.
    val featureId = row.globalId
    val before = drain()
    assertEquals(0, before.blobsUploaded)
    assertTrue(portal.requestsTo("presign-upload").isEmpty())

    compose.onNodeWithTag("form.submit").performClick()
    waitFor(what = "record queued") {
      runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION) }.isNotEmpty()
    }
    val released = runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single()
    assertEquals("released with the insert", BlobStates.PENDING, released.state)

    val result = drain()
    assertEquals(1, result.synced)
    // Photo first, then the record that carries it (then the read-back that caches it), and no separate attachment call.
    val steps = portal.requests
      .filter { "presign-upload" in it.path || "/storage/upload/" in it.path || it.path.endsWith("/features") }
      .map { it.method + " " + if ("presign-upload" in it.path) "presign" else if ("/storage/upload/" in it.path) "put" else "features" }
    assertEquals(listOf("POST presign", "PUT put", "POST features", "GET features"), steps)
    assertTrue(portal.requestsTo("/attachments").isEmpty())
    assertNull(portal.requests.single { it.method == "PUT" }.authorization)
    val body = Json.parseToJsonElement(portal.requests.single { it.method == "POST" && it.path.endsWith("/features") }.body!!).jsonObject
    val feature = body.getValue("features").jsonArray.single().jsonObject
    assertEquals(featureId, feature.getValue("globalId").jsonPrimitive.content)
    val answer = feature.getValue("properties").jsonObject.getValue("photo").jsonArray.single().jsonObject
    assertEquals(setOf("name", "mimeType", "sizeBytes", "url", "key"), answer.keys)
    assertEquals("image/jpeg", answer.getValue("mimeType").jsonPrimitive.content)
    assertEquals(row.sizeBytes, answer.getValue("sizeBytes").jsonPrimitive.long)
    assertTrue(answer.getValue("key").jsonPrimitive.content.startsWith("fixture/"))
    assertFalse("sent photo is deleted", file.exists())
    assertTrue(runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty())
  }

  private val noPhotoQuestionSchema = """
    {"schemaVersion":1,"id":"${FixturePortal.Ids.FORM}","title":"Plain survey",
     "questions":[{"id":"name","type":"text","label":"Name"}]}
  """.trimIndent()

  @Test
  fun aFormWithNoPhotoQuestionStillTakesPhotosForTheRecordAndSendsThemAsAttachments() {
    openPhotoForm(noPhotoQuestionSchema)

    compose.onNodeWithTag("form.photo.add._attachments").performScrollTo().performClick()
    waitFor(what = "camera screen") { hasTag("screen.camera") }
    waitFor(what = "shutter enabled") {
      compose.onAllNodes(hasTestTag("camera.shutter") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
    }
    flow.shoot("camera.thumb.0")
    val row = runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single()
    assertNull("a layer photo belongs to no question", row.fieldKey)
    assertEquals(BlobStates.HELD, row.state)
    compose.onNodeWithTag("camera.done").performClick()
    waitFor(what = "photo in the form") { hasTag("form.photo._attachments.${row.id}") }

    compose.onNodeWithTag("form.submit").performClick()
    waitFor(what = "record queued") {
      runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION) }.isNotEmpty()
    }
    assertEquals(BlobStates.PENDING, runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single().state)
    val queued = runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION) }.single()
    app.connectivity.setOverride(null)
    val result = drain()
    assertEquals(1, result.synced)
    assertTrue("sent as an attachment of the new feature", portal.requestsTo("/attachments").isNotEmpty())
    assertTrue(runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty())

    // Once sent, the queue row is gone, but the feature stays on the phone: the map and the
    // details sheet still find it (they said "no longer on this device" and dropped it before).
    val ref = org.gratisgis.field.ui.details.FeatureRef(queued.collectionId, queued.dataLayerId, queued.layerKey, queued.globalId)
    assertTrue(runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION) }.isEmpty())
    assertTrue(
      "the sent feature is still cached",
      runBlocking(Dispatchers.IO) { app.db.features().get(queued.collectionId, queued.dataLayerId, queued.layerKey, queued.globalId) } != null,
    )
    val loaded = runBlocking { org.gratisgis.field.ui.details.FeatureLoader(app).load(ref) }
    assertTrue("the details sheet can open it", loaded != null)
    assertFalse("and it is no longer waiting to be sent", loaded!!.queued)
  }

  @Test
  fun aRefusedInsertWithNoCachedCopyStillOpensItsSheet() {
    openPhotoForm(noPhotoQuestionSchema)
    compose.onNodeWithTag("form.submit").performClick()
    waitFor(what = "record queued") {
      runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION) }.isNotEmpty()
    }
    val row = runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION) }.single()
    runBlocking(Dispatchers.IO) { app.db.queue().upsert(row.copy(syncStatus = "rejected")) }
    val ref = org.gratisgis.field.ui.details.FeatureRef(row.collectionId, row.dataLayerId, row.layerKey, row.globalId)
    val loaded = runBlocking { org.gratisgis.field.ui.details.FeatureLoader(app).load(ref) }
    assertTrue("the sheet opens so the person can discard it", loaded != null)
    assertTrue(loaded!!.onlyOnPhone)
    assertTrue("it is marked refused, so the sheet offers Delete and no Edit", loaded.refused)
  }

  @Test
  fun aLayerThatRefusesAttachmentsOffersNoPhotoSection() {
    openPhotoForm(noPhotoQuestionSchema, attachmentsEnabled = false)
    compose.onNodeWithTag("form.input.name").assertExists()
    assertFalse(hasTag("form.photo.add._attachments"))
    assertFalse(hasTag("form.input._attachments"))
  }

  @Test
  fun theCameraAndTheFormShareOneKeyForLayerPhotos() {
    assertEquals(
      org.gratisgis.field.feature.camera.LAYER_ATTACHMENTS_KEY,
      org.gratisgis.field.feature.forms.ui.ATTACHMENTS_PATH,
    )
  }

  @Test
  fun deletingAPhotoInTheCameraRemovesTheRowAndTheFile() {
    openPhotoForm()
    compose.onNodeWithTag("form.photo.add.photo").performScrollTo().performClick()
    waitFor(what = "shutter enabled") {
      compose.onAllNodes(hasTestTag("camera.shutter") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
    }
    flow.shoot("camera.thumb.0")
    val file = java.io.File(runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single().filePath)

    compose.onNodeWithTag("camera.delete.0").performClick()
    waitFor(what = "thumbnail gone") { !hasTag("camera.thumb.0") }
    waitFor(what = "row gone") { runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty() }
    assertFalse(file.exists())
  }

  @Test
  fun aPhotoIsStampedWithTheLiveFixAndSavedShowsOnlyAfterAShot() {
    openPhotoForm()
    val gps = app.locationSource as org.gratisgis.field.core.location.ManualLocationSource
    gps.emit(38.3581, -81.6349, accuracyM = 4.0)
    compose.onNodeWithTag("form.photo.add.photo").performScrollTo().performClick()
    waitFor(what = "shutter enabled") {
      compose.onAllNodes(hasTestTag("camera.shutter") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
    }
    waitFor(what = "stamp with the fix") {
      runCatching { compose.onNodeWithTag("camera.stamp").assertTextContains("38.35810", substring = true) }.isSuccess
    }
    flow.shoot("camera.thumb.0")
    val row = runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single()
    val ll = FloatArray(2)
    val hasPosition = android.media.ExifInterface(row.filePath).getLatLong(ll)
    assertTrue("the JPEG carries the fix", hasPosition && Math.abs(ll[0] - 38.3581) < 1e-3 && Math.abs(ll[1] + 81.6349) < 1e-3)
    // Saved shows after a shot, but not after a delete.
    waitFor(what = "saved") { hasTag("camera.saved") }
    waitFor(what = "saved gone") { !hasTag("camera.saved") }
    compose.onNodeWithTag("camera.delete.0").performClick()
    waitFor(what = "thumbnail gone") { !hasTag("camera.thumb.0") }
    assertFalse("a delete does not say Saved", hasTag("camera.saved"))
  }

  @Test
  fun theCameraStaysOpenForSeveralShotsAndCountsThem() {
    openPhotoForm()
    compose.onNodeWithTag("form.photo.add.photo").performScrollTo().performClick()
    waitFor(what = "shutter enabled") {
      compose.onAllNodes(hasTestTag("camera.shutter") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
    }
    val shutter = compose.onNodeWithTag("camera.shutter").getBoundsInRoot()
    assertTrue("shutter is at least 72dp, was ${shutter.right - shutter.left}", shutter.right - shutter.left >= 72.dp)
    flow.shoot("camera.thumb.0")
    flow.shoot("camera.thumb.1")
    compose.onNodeWithTag("camera.count").assertTextEquals("Photos: 2")
    assertEquals(2, runBlocking(Dispatchers.IO) { app.db.blobs().all() }.size)
  }

  @Test
  fun removingAPhotoFromTheFormAsksFirst() {
    openPhotoForm()
    compose.onNodeWithTag("form.photo.add.photo").performScrollTo().performClick()
    waitFor(what = "shutter enabled") {
      compose.onAllNodes(hasTestTag("camera.shutter") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
    }
    flow.shoot("camera.thumb.0")
    val row = runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single()
    compose.onNodeWithTag("camera.done").performClick()
    waitFor(what = "photo in the form") { hasTag("form.photo.photo.${row.id}") }

    // Remove asks first; Keep leaves the photo and its file alone.
    compose.onNodeWithTag("form.photo.remove.photo.${row.id}").performScrollTo().performClick()
    waitFor(what = "confirm") { hasTag("form.photo.discard.keep.photo") }
    compose.onNodeWithTag("form.photo.discard.keep.photo").performClick()
    waitFor(what = "dialog closed") { !hasTag("form.photo.discard.keep.photo") }
    assertTrue(java.io.File(row.filePath).exists())
    assertTrue(hasTag("form.photo.photo.${row.id}"))

    // Discard removes the row and the file.
    compose.onNodeWithTag("form.photo.remove.photo.${row.id}").performScrollTo().performClick()
    waitFor(what = "confirm again") { hasTag("form.photo.discard.confirm.photo") }
    compose.onNodeWithTag("form.photo.discard.confirm.photo").performClick()
    waitFor(what = "photo gone") { !hasTag("form.photo.photo.${row.id}") }
    waitFor(what = "row gone") { runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty() }
    assertFalse(java.io.File(row.filePath).exists())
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
        "POST" to "features", "GET" to "features",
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
  fun aHeldFormPhotoIsNotSentWithItsRecordAndStaysOnTheDevice() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedInsert(globalId)
    val file = seedBlob(globalId, "open-form", BlobStates.HELD, fieldKey = "photo")

    val result = drain()

    assertEquals(1, result.synced)
    assertTrue("a held photo is never uploaded", portal.requestsTo("presign-upload").isEmpty())
    assertTrue(file.isFile)
    assertEquals(BlobStates.HELD, runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single().state)
  }

  @Test
  fun anUploadIsReusedForADayButSentAgainAfterThat() {
    FixtureSession.install(signedIn = true)
    val fresh = seedBlob(UUID.randomUUID().toString(), "fresh", storedAt = Instant.now().minusSeconds(3600))
    val stale = seedBlob(UUID.randomUUID().toString(), "stale", storedAt = Instant.now().minusSeconds(25 * 3600))

    val result = drain()

    assertEquals(2, result.blobsUploaded)
    assertFalse(fresh.exists() || stale.exists())
    // Only the old one went to storage again; both were registered.
    assertEquals(1, portal.requestsTo("presign-upload").size)
    assertEquals(1, portal.requestsTo("/storage/upload/").size)
    val registered = portal.requestsTo("/attachments").map { it.body.orEmpty() }
    assertEquals(2, registered.size)
    assertTrue(registered.any { "earlier-fresh" in it })
    assertTrue(registered.none { "earlier-stale" in it })
  }

  @Test
  fun aFormPhotoGoesUpWithItsInsertAndOnlyThatFileIsDeleted() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedInsert(globalId)
    val sent = seedBlob(globalId, "sent", fieldKey = "photo")

    assertEquals(1, drain().synced)

    assertTrue("the insert carried the photo", portal.requests.first { it.method == "POST" && it.path.endsWith("/features") }.body!!.contains("fixture/"))
    assertFalse(sent.exists())
    assertTrue(runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty())
  }

  @Test
  fun whereTheAccountMayEditTheRecordLandsFirstAndAFailingPhotoDoesNotHoldItBack() {
    FixtureSession.install(signedIn = true)
    storeFieldAccess(canEdit = true)
    val globalId = UUID.randomUUID().toString()
    portal.setLiveFeature(globalId, """{"type":"Feature","geometry":null,"properties":{"_global_id":"$globalId","_observation_id":"obs-1"}}""")
    seedInsert(globalId)
    val photo = seedBlob(globalId, "slow", fieldKey = "photo")
    portal.failNext("presign-upload", 500)

    val first = drain()

    assertEquals("the record is on the server although its photo is not", 1, first.synced)
    val insertBody = portal.requests.first { it.method == "POST" && it.path.endsWith("/features") }.body!!
    assertFalse("the insert carries no photo answer", insertBody.contains("fixture/"))
    assertTrue("the photo stays on the device", photo.isFile)
    assertEquals(1, first.blobsRemaining)
    assertEquals(BlobStates.FAILED, runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single().state)
    assertTrue("nothing was written to the record yet", portal.requests.none { it.method == "PATCH" })

    val second = drain()

    assertEquals(1, second.blobsUploaded)
    assertEquals(0, second.blobsRemaining)
    val patch = portal.requests.single { it.method == "PATCH" }
    assertTrue("only the photo question is written", patch.body!!.contains("\"photo\"") && patch.body!!.contains("fixture/"))
    assertTrue("the write is guarded by the observation id just read", patch.body!!.contains("obs-1"))
    assertFalse("the file is deleted once the descriptors are written", photo.exists())
    assertTrue(runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty())
  }

  @Test
  fun aPortalThatAddsPhotosItselfTakesTheRecordFirstEvenInAnAddOnlyCollectionWithAWindow() {
    FixtureSession.install(signedIn = true)
    storeFieldAccess(canEdit = false, photosAfterRecord = true, ownEditWindow = true)
    val globalId = UUID.randomUUID().toString()
    seedInsert(globalId)
    val photo = seedBlob(globalId, "late", fieldKey = "photo")
    portal.failNext("presign-upload", 500)

    val first = drain()
    assertEquals(1, first.synced)
    assertFalse("the insert carries no photo", portal.requests.first { it.method == "POST" && it.path.endsWith("/features") }.body!!.contains("fixture/"))
    assertTrue(photo.isFile)

    val second = drain()
    assertEquals(1, second.blobsUploaded)
    val write = portal.requests.single { it.method == "PATCH" }
    assertTrue("the photos route is used, not a plain edit", write.path.endsWith("/photos"))
    assertTrue(write.body!!.contains("fixture/"))
    assertFalse(photo.exists())
  }

  @Test
  fun anOlderPortalWithAnOwnEditWindowKeepsThePhotosFirst() {
    FixtureSession.install(signedIn = true)
    storeFieldAccess(canEdit = true, photosAfterRecord = false, ownEditWindow = true)
    val globalId = UUID.randomUUID().toString()
    seedInsert(globalId)
    val photo = seedBlob(globalId, "early", fieldKey = "photo")

    assertEquals(1, drain().synced)

    assertTrue("a window would refuse the later edit, so the photos go with the record", portal.requests.first { it.method == "POST" && it.path.endsWith("/features") }.body!!.contains("fixture/"))
    assertTrue(portal.requests.none { it.method == "PATCH" })
    assertFalse(photo.exists())
  }

  @Test
  fun aRecordThePortalCannotFindKeepsItsPhotosForAPersonInsteadOfDeletingThem() {
    FixtureSession.install(signedIn = true)
    storeFieldAccess(canEdit = false, photosAfterRecord = true)
    val globalId = UUID.randomUUID().toString()
    // The record landed earlier; nothing is queued, one photo waits.
    val photo = seedBlob(globalId, "orphan", fieldKey = "photo")
    portal.failNext("/photos", 404)

    val result = drain()

    assertEquals(0, result.blobsUploaded)
    assertTrue("the file is kept", photo.isFile)
    assertEquals(BlobStates.REJECTED, runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single().state)
  }

  @Test
  fun whereTheAccountMayOnlyAddRecordsThePhotosStillGoFirst() {
    FixtureSession.install(signedIn = true)
    storeFieldAccess(canEdit = false)
    val globalId = UUID.randomUUID().toString()
    seedInsert(globalId)
    val photo = seedBlob(globalId, "first", fieldKey = "photo")

    assertEquals(1, drain().synced)

    assertTrue("the insert carries the photo", portal.requests.first { it.method == "POST" && it.path.endsWith("/features") }.body!!.contains("fixture/"))
    assertTrue("no edit is attempted on an add-only collection", portal.requests.none { it.method == "PATCH" })
    assertFalse(photo.exists())
  }

  @Test
  fun anInsertThatHadAlreadyLandedDeletesItsOwnPhotosAndKeepsALaterEditsPhoto() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    // An earlier attempt created the feature (with P1) and only the answer was lost.
    portal.setLiveFeature(globalId, """{"type":"Feature","geometry":null,"properties":{"_global_id":"$globalId"}}""")
    seedInsert(globalId, mayHaveReachedServer = true)
    // The later edit's own row is still queued behind the insert, and takes its photo with it.
    seedInsert(globalId, op = "update")
    val first = seedBlob(globalId, "first-attempt", state = BlobStates.INSERT_SENT, fieldKey = "photo")
    // P2 was released by a later edit of the feature and belongs to that edit's own update row.
    val later = seedBlob(globalId, "later-edit", fieldKey = "photo")

    assertEquals(1, drain().synced)

    assertFalse("the photo the first attempt sent is deleted", first.exists())
    assertTrue("the photo for the later edit is still on the device", later.isFile)
    assertEquals(1, runBlocking(Dispatchers.IO) { app.db.blobs().all() }.size)
    assertTrue(portal.requests.none { it.method == "POST" && it.path.endsWith("/features") })
    assertTrue("nothing is uploaded again", portal.requestsTo("presign-upload").isEmpty())
  }

  @Test
  fun aDrainStopsWhenTheSessionMovedToAnotherAccount() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedInsert(globalId)

    val result = runBlocking(Dispatchers.IO) {
      PortalClient("${portal.baseUrl}/api", app.auth, portal.engine()).use { client ->
        QueueDrain(app.db, app.engine.await(), client, app.blobStore, sessionMatches = { false })
          .drain(FixturePortal.Ids.COLLECTION, scope, manual = true)
      }
    }

    assertEquals(0, result.synced)
    assertTrue("nothing went out under the other account's token", portal.requests.none { it.method == "POST" && it.path.endsWith("/features") })
    assertEquals("the row waits for its owner", 1, runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION) }.size)
  }

  @Test
  fun aDraftForARecordAlreadyQueuedIsDroppedAtStartup() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedInsert(globalId)
    val other = UUID.randomUUID().toString()
    runBlocking(Dispatchers.IO) {
      for (id in listOf(globalId, other)) {
        app.db.drafts().upsert(
          org.gratisgis.field.core.database.DraftEntity(
            id = id,
            collectionId = FixturePortal.Ids.COLLECTION,
            formId = "points",
            layerKey = "points",
            dataLayerId = FixturePortal.Ids.DATA_LAYER,
            responseJson = "{}",
            updatedAt = Instant.now().toString(),
            ownerUserId = FixtureTokens.SUBJECT,
            portal = scope.portal,
          ),
        )
      }
      app.reconcileDrafts()
    }
    val left = runBlocking(Dispatchers.IO) { app.db.drafts().all() }.map { it.id }
    assertEquals("only the draft with no queued record stays", listOf(other), left)
  }

  private var lastBlobId = ""

  /** The placeholder an entry's answer holds for the file [id]. */
  private fun ph(id: String) = """{"pendingFile":"$id"}"""

  private fun entry(note: String, vararg files: String) =
    if (files.isEmpty()) """{"note":"$note"}""" else """{"note":"$note","photo":[${files.joinToString(",")}]}"""

  private fun record(vararg entries: String) = """{"visits":[${entries.joinToString(",")}]}"""

  private fun sentVisits(): kotlinx.serialization.json.JsonArray {
    val body = portal.requests.last { it.method == "POST" && it.path.endsWith("/features") }.body!!
    val props = Json.parseToJsonElement(body).jsonObject["features"]!!.jsonArray[0].jsonObject["properties"]!!.jsonObject
    return props["visits"]!!.jsonArray
  }

  private fun blobsLeft() = runBlocking(Dispatchers.IO) { app.db.blobs().all() }

  private fun patchBodies(globalId: String) =
    portal.requests.filter { it.method == "PATCH" && it.path.endsWith("/features/$globalId") && it.body != null }.map { it.body!! }

  private fun patchedVisits(globalId: String): kotlinx.serialization.json.JsonArray {
    val props = Json.parseToJsonElement(patchBodies(globalId).last()).jsonObject.let { it["properties"]?.jsonObject ?: it }
    return props["visits"]!!.jsonArray
  }

  private fun queuedRow(globalId: String) = runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION).first { it.globalId == globalId } }

  private fun rowsOf(globalId: String) = runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION).filter { it.globalId == globalId } }

  private val storedPhoto = """{"name":"old.jpg","mimeType":"image/jpeg","sizeBytes":9,"url":"https://storage.test/old.jpg","key":"feature-attachment/old.jpg"}"""

  @Test
  fun aFileNamedInAnEntryGoesIntoThatEntryAndNothingOfTheRuleLeavesThePhone() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    val second = seedBlob(globalId, "second", fieldKey = "visits[1].photo"); val secondId = lastBlobId
    val third = seedBlob(globalId, "third", fieldKey = "visits[2].photo"); val thirdId = lastBlobId
    seedInsert(globalId, properties = record(entry("one"), entry("two", ph(secondId)), entry("three", ph(thirdId))))

    assertEquals(1, drain().synced)

    val body = portal.requests.first { it.method == "POST" && it.path.endsWith("/features") }.body!!
    assertFalse("no placeholder leaves the phone", body.contains("pendingFile"))
    val visits = sentVisits()
    assertNull("entry one has no file", visits[0].jsonObject["photo"])
    assertEquals(1, visits[1].jsonObject["photo"]!!.jsonArray.size)
    assertEquals(1, visits[2].jsonObject["photo"]!!.jsonArray.size)
    assertEquals("two", visits[1].jsonObject["note"]!!.jsonPrimitive.content)
    assertFalse(second.exists())
    assertFalse(third.exists())
    assertTrue(blobsLeft().isEmpty())
  }

  @Test
  fun anInsertThatFailedAfterTheUploadsLandsTheSameFilesInTheSameEntriesOnRetryWithoutSendingTheBytesAgain() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedBlob(globalId, "second", fieldKey = "visits[1].photo"); val a = lastBlobId
    seedBlob(globalId, "third", fieldKey = "visits[2].photo"); val b = lastBlobId
    seedInsert(globalId, properties = record(entry("one"), entry("two", ph(a)), entry("three", ph(b))))
    // The files go up, then the record does not arrive: the phone is left with the record and its files.
    portal.failNext("/features", 500, method = "POST")

    assertEquals(0, drain().synced)
    assertEquals("both files stay for the retry", 2, blobsLeft().size)
    val uploadsBefore = portal.requestsTo("presign-upload").size
    assertEquals(2, uploadsBefore)

    // The app is reopened and a new drain sends the record once, with the files where they belong.
    assertEquals(1, drain().synced)
    assertEquals("the bytes were not sent again", uploadsBefore, portal.requestsTo("presign-upload").size)
    val visits = sentVisits()
    assertNull(visits[0].jsonObject["photo"])
    assertEquals(1, visits[1].jsonObject["photo"]!!.jsonArray.size)
    assertEquals(1, visits[2].jsonObject["photo"]!!.jsonArray.size)
    assertTrue(blobsLeft().isEmpty())
  }

  @Test
  fun aWriteThatNamesAFileThePhoneNoLongerHasIsNotSentAndFailsWhereThePersonSeesIt() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedInsert(globalId, properties = record(entry("one", ph("no-such-file"))))

    val result = drain()

    assertEquals(0, result.synced)
    assertTrue("nothing was sent without the photo", portal.requests.none { it.method == "POST" && it.path.endsWith("/features") })
    val row = queuedRow(globalId)
    assertEquals("the write is still there", "failed", row.syncStatus)
    assertTrue("with a reason the person can read", row.failureJson!!.contains("missing on this phone"))
  }

  @Test
  fun aFileAddedToAnEntryOfAnEditGoesAfterWhatTheEntryHolds() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    val added = seedBlob(globalId, "added", fieldKey = "visits[0].photo"); val id = lastBlobId
    seedInsert(globalId, op = "update", properties = record(entry("one", storedPhoto, ph(id)), entry("two")))

    assertEquals(1, drain().synced)

    val body = patchBodies(globalId).last()
    assertFalse(body.contains("pendingFile"))
    val visits = patchedVisits(globalId)
    val photos = visits[0].jsonObject["photo"]!!.jsonArray
    assertEquals(2, photos.size)
    assertEquals("feature-attachment/old.jpg", photos[0].jsonObject["key"]!!.jsonPrimitive.content)
    assertNull(visits[1].jsonObject["photo"])
    assertFalse(added.exists())
  }

  @Test
  fun aStoredFileThePersonTookOffStaysOffWhenANewOneIsAdded() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedBlob(globalId, "added", fieldKey = "visits[0].photo"); val id = lastBlobId
    // The entry as the person saved it holds no stored file; the server's copy is not consulted for it.
    seedInsert(globalId, op = "update", properties = record(entry("one", ph(id))))

    assertEquals(1, drain().synced)

    val photos = patchedVisits(globalId)[0].jsonObject["photo"]!!.jsonArray
    assertEquals(1, photos.size)
    assertTrue(photos[0].jsonObject["key"]!!.jsonPrimitive.content != "feature-attachment/old.jpg")
  }

  @Test
  fun anEntryFileThatOnlyFailedOnABadConnectionIsRetriedAndSent() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    val file = seedBlob(globalId, "later", state = BlobStates.FAILED, fieldKey = "visits[0].photo",
      failureJson = """{"code":"sync.unexpected","params":{"error":"timeout"}}""")
    seedInsert(globalId, op = "update", properties = record(entry("one", ph(lastBlobId))))

    assertEquals(1, drain().synced)

    assertEquals(1, patchedVisits(globalId)[0].jsonObject["photo"]!!.jsonArray.size)
    assertFalse(file.exists())
  }

  @Test
  fun aFileWithNoPlaceLeftIsNeverRetriedOrThrownAway() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedInsert(globalId, op = "update", properties = record(entry("one")))
    val file = seedBlob(globalId, "stranded", state = BlobStates.FAILED, fieldKey = "visits[0].photo",
      failureJson = """{"code":"${BlobStates.ENTRY_GONE}"}""")

    drain()
    drain()

    assertTrue(portal.requestsTo("presign-upload").isEmpty())
    assertTrue(file.isFile)
    val kept = blobsLeft().single()
    assertTrue(BlobStates.isStranded(kept.state, kept.failureJson))
  }

  @Test
  fun aSecondOfflineEditThatAddsAnEntryWithAPhotoKeepsItsPhotoWhenTheFirstEditSendsFirst() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedBlob(globalId, "second", fieldKey = "visits[1].photo"); val id = lastBlobId
    seedInsert(globalId, op = "update", properties = record(entry("one")))
    seedInsert(globalId, op = "update", properties = record(entry("one"), entry("two", ph(id))))

    // One write of a record goes per pass, so the second edit goes in the next one.
    assertEquals(1, drain().synced)
    assertEquals(1, drain().synced)

    val bodies = patchBodies(globalId)
    assertFalse("the first edit does not carry the second edit's photo", bodies.first().contains("fixture/"))
    assertTrue("the second edit carries it", bodies.last().contains("fixture/"))
    assertTrue(blobsLeft().isEmpty())
  }

  @Test
  fun anEditThatAddsAnEntryWithAPhotoToAnUnsentNewRecordKeepsItsPhotoForTheEdit() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedBlob(globalId, "second", fieldKey = "visits[1].photo"); val id = lastBlobId
    seedInsert(globalId, properties = record(entry("one")))
    seedInsert(globalId, op = "update", properties = record(entry("one"), entry("two", ph(id))))

    drain()
    drain()

    assertTrue("the insert did not take the edit's photo", portal.requests.none { it.method == "POST" && it.path.endsWith("/features") && it.body!!.contains("fixture/") })
    assertTrue("the edit's photo went with the edit", patchBodies(globalId).any { it.contains("fixture/") })
    assertTrue(blobsLeft().isEmpty())
  }

  @Test
  fun aFileHeldForAnEditStillOpenOnScreenIsLeftAloneWhenTheEarlierEditSends() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedInsert(globalId, op = "update", properties = record(entry("one")))
    val held = seedBlob(globalId, "open", state = BlobStates.HELD, fieldKey = "visits[1].photo")

    assertEquals(1, drain().synced)

    assertTrue(held.isFile)
    assertEquals(BlobStates.HELD, blobsLeft().single().state)
  }

  private fun parkedPlan(globalId: String, props: String) = org.gratisgis.field.feature.sync.ConflictReapplyPlan.Patch(
    globalId, Json.parseToJsonElement(props).jsonObject, null, "obs-theirs",
  )

  private fun reapply(globalId: String, plan: org.gratisgis.field.feature.sync.ConflictReapplyPlan, row: org.gratisgis.field.core.database.QueueEntity = queuedRow(globalId)) {
    runBlocking(Dispatchers.IO) {
      PortalClient("${portal.baseUrl}/api", app.auth, portal.engine()).use { client ->
        org.gratisgis.field.feature.sync.ConflictReapplier(app.db, client, app.engine.await(), app.blobStore, scope) { true }.apply(row, plan)
      }
    }
  }

  @Test
  fun keepingMineOnAConflictedFirstEditPutsTheFileInItAndTheWaitingEditGetsTheDescriptor() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedBlob(globalId, "shared", fieldKey = "visits[1].photo"); val id = lastBlobId
    val mine = record(entry("one"), entry("two", ph(id)))
    seedInsert(globalId, op = "update", properties = mine)
    seedInsert(globalId, op = "update", properties = mine)
    val first = rowsOf(globalId).minByOrNull { it.queuedAt }!!

    reapply(globalId, parkedPlan(globalId, mine), first)

    assertTrue("the first edit carries the file", patchBodies(globalId).last().contains("fixture/"))
    assertTrue("the file is off the phone, it is on the server", blobsLeft().isEmpty())
    val waiting = rowsOf(globalId).single { it.id != first.id }
    assertFalse("the waiting edit no longer names a file", waiting.propertiesJson!!.contains("pendingFile"))
    assertTrue("it holds the descriptor instead", waiting.propertiesJson!!.contains("fixture/"))
    // It then sends with no second upload.
    val uploads = portal.requestsTo("presign-upload").size
    assertEquals(1, drain().synced)
    assertEquals(uploads, portal.requestsTo("presign-upload").size)
  }

  @Test
  fun keepingTheServersVersionLeavesTheFileForTheWaitingEditAndNeverLosesIt() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedBlob(globalId, "shared", fieldKey = "visits[1].photo"); val id = lastBlobId
    val mine = record(entry("one"), entry("two", ph(id)))
    seedInsert(globalId, op = "update", properties = mine)
    seedInsert(globalId, op = "update", properties = mine)
    val first = rowsOf(globalId).minByOrNull { it.queuedAt }!!

    reapply(globalId, parkedPlan(globalId, """{"note":"theirs"}"""), first)

    assertFalse("the server's version carries no file", patchBodies(globalId).last().contains("pendingFile"))
    assertEquals("the file stays for the edit that still names it", 1, blobsLeft().size)
    assertFalse(BlobStates.isStranded(blobsLeft().single().state, blobsLeft().single().failureJson))
    assertEquals(1, drain().synced)
    assertTrue(patchBodies(globalId).last().contains("fixture/"))
    assertEquals("one upload in all", 1, portal.requestsTo("presign-upload").size)
    assertTrue(blobsLeft().isEmpty())
  }

  private fun liveFeatureWith(version: String) =
    """{"type":"Feature","id":"x","properties":{"_observation_id":"$version","pics":[$storedPhoto]}}"""

  private fun reapplyRefused(globalId: String, row: org.gratisgis.field.core.database.QueueEntity = queuedRow(globalId)): Boolean =
    try {
      reapply(globalId, parkedPlan(globalId, """{"name":"B"}"""), row)
      false
    } catch (_: IllegalStateException) {
      true
    }

  @Test
  fun keepingMineAddsAQuestionsPhotosToTheOnesTheRecordHasAtTheVersionTheWriteIsBasedOn() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedBlob(globalId, "new", fieldKey = "pics")
    seedInsert(globalId, op = "update", properties = """{"name":"B"}""")
    portal.setLiveFeature(globalId, liveFeatureWith("obs-theirs"))

    assertFalse(reapplyRefused(globalId))

    val body = patchBodies(globalId).last()
    assertTrue("the photo the record had stays", body.contains("old.jpg"))
    assertTrue("the new photo joins it", body.contains("fixture/"))
    assertTrue(blobsLeft().isEmpty())
  }

  @Test
  fun keepingMineSendsNothingWhenThePhotosChangedOnTheServerSinceThePlan() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedBlob(globalId, "new", fieldKey = "pics")
    seedInsert(globalId, op = "update", properties = """{"name":"B"}""")
    portal.setLiveFeature(globalId, liveFeatureWith("obs-newer"))

    assertTrue(reapplyRefused(globalId))

    assertTrue("no write went out", patchBodies(globalId).isEmpty())
    assertEquals("the row stays queued", 1, rowsOf(globalId).size)
    assertEquals("the file stays on the phone", 1, blobsLeft().size)
  }

  @Test
  fun keepingMineSendsNothingWhenThePhotosCannotBeReadAndNothingIsParked() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedBlob(globalId, "new", fieldKey = "pics")
    seedInsert(globalId, op = "update", properties = """{"name":"B"}""")
    portal.failNext("features", 500, times = 5, method = "GET")

    // The named error, which the Outbox turns into its translated notice, not a plain failure.
    val named = try {
      reapply(globalId, parkedPlan(globalId, """{"name":"B"}"""))
      false
    } catch (_: org.gratisgis.field.feature.sync.LiveRecordUnreadable) {
      true
    }
    assertTrue(named)

    assertTrue(patchBodies(globalId).isEmpty())
    assertEquals(1, rowsOf(globalId).size)
    assertEquals(1, blobsLeft().size)
  }

  @Test
  fun aParkedVersionIsUsedForThePhotosOnlyWhenItIsTheVersionTheWriteIsBasedOn() {
    FixtureSession.install(signedIn = true)
    val same = UUID.randomUUID().toString()
    seedBlob(same, "new", fieldKey = "pics")
    seedInsert(same, op = "update", properties = """{"name":"B"}""")
    portal.failNext("features", 500, times = 5, method = "GET")
    assertFalse(reapplyRefused(same, queuedRow(same).copy(conflictCurrentJson = liveFeatureWith("obs-theirs"))))
    assertTrue(patchBodies(same).last().contains("old.jpg"))

    val other = UUID.randomUUID().toString()
    seedBlob(other, "new", fieldKey = "pics")
    seedInsert(other, op = "update", properties = """{"name":"B"}""")
    portal.failNext("features", 500, times = 5, method = "GET")
    assertTrue(reapplyRefused(other, queuedRow(other).copy(conflictCurrentJson = liveFeatureWith("obs-older"))))
    assertTrue(patchBodies(other).isEmpty())
  }

  @Test
  fun keepingTheServersVersionWithNoOtherWriteSetsTheFileAsideForThePerson() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    val file = seedBlob(globalId, "added", fieldKey = "visits[0].photo"); val id = lastBlobId
    seedInsert(globalId, op = "update", properties = record(entry("mine", ph(id))))

    reapply(globalId, parkedPlan(globalId, """{"note":"theirs"}"""))
    // The write is gone; nothing names the file, and the live record has no such file.
    runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION).forEach { app.db.queue().delete(it.collectionId, it.id) } }
    drain()

    assertTrue("kept on the phone", file.isFile)
    val kept = blobsLeft().single()
    assertTrue(BlobStates.isStranded(kept.state, kept.failureJson))
  }

  @Test
  fun aFileMarkedRemovedIsDeletedBySweepAndNeverSent() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    val file = seedBlob(globalId, "mid", state = BlobStates.REMOVED, fieldKey = "visits[0].photo")
    drain()
    assertTrue(blobsLeft().isEmpty())
    assertFalse(file.exists())
    assertTrue(portal.requestsTo("presign-upload").isEmpty())
  }

  @Test
  fun removingAFileTakenInThisEditDeletesItButOneAWaitingWriteNamesIsLeftAlone() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    val mine = seedBlob(globalId, "mine", state = BlobStates.HELD, fieldKey = "visits[1].photo"); val heldId = lastBlobId
    val queued = seedBlob(globalId, "queued", fieldKey = "visits[0].photo"); val queuedId = lastBlobId
    seedInsert(globalId, properties = record(entry("one", ph(queuedId))))
    runBlocking(Dispatchers.IO) { app.blobStore.removeEntryFiles(scope, listOf(heldId, queuedId)) }
    assertFalse("a file of this edit goes at once", mine.exists())
    assertTrue("a file a waiting write names stays, so leaving without saving undoes nothing", queued.isFile)
    assertEquals(1, drain().synced)
    assertEquals(1, sentVisits()[0].jsonObject["photo"]!!.jsonArray.size)
  }

  @Test
  fun sendingWithoutTheMissingFileTakesOnlyThatPlaceholderOutAndTheRecordGoes() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    seedBlob(globalId, "here", fieldKey = "visits[1].photo"); val here = lastBlobId
    seedInsert(globalId, properties = record(entry("one", ph("gone")), entry("two", ph(here))))
    assertEquals(0, drain().synced)
    val failed = queuedRow(globalId)
    assertTrue(org.gratisgis.field.feature.sync.MissingFile.isMissing(failed.failureJson))
    assertTrue(runBlocking(Dispatchers.IO) { org.gratisgis.field.feature.sync.MissingFile.sendWithout(app.db, failed, scope) })
    assertEquals(1, drain(manual = true).synced)
    val visits = sentVisits()
    assertEquals(0, visits[0].jsonObject["photo"]?.jsonArray?.size ?: 0)
    assertEquals(1, visits[1].jsonObject["photo"]!!.jsonArray.size)
  }

  @Test
  fun anErrorAnswerFromThePortalIsNotReadAsTheRecordAndStrandsNothing() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    val file = seedBlob(globalId, "wait", fieldKey = "visits[0].photo"); val id = lastBlobId
    runBlocking(Dispatchers.IO) { app.db.blobs().setStorage(id, "feature-attachment/wait.jpg", "https://storage.test/wait.jpg", Instant.now().toString()) }
    portal.failNext("/features", 502, method = "GET")
    drain()
    assertTrue(file.isFile)
    assertFalse(BlobStates.isStranded(blobsLeft().single().state, blobsLeft().single().failureJson))
  }

  @Test
  fun anUploadedFileTheLiveRecordShowsIsDeletedBySweepAndOneItDoesNotShowIsSetAside() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    val landed = seedBlob(globalId, "landed", fieldKey = "visits[0].photo"); val landedId = lastBlobId
    val missing = seedBlob(globalId, "missing", fieldKey = "visits[1].photo"); val missingId = lastBlobId
    runBlocking(Dispatchers.IO) {
      app.db.blobs().setStorage(landedId, "feature-attachment/landed.jpg", "https://storage.test/landed.jpg", Instant.now().toString())
      app.db.blobs().setStorage(missingId, "feature-attachment/missing.jpg", "https://storage.test/missing.jpg", Instant.now().toString())
    }
    portal.setLiveFeature(globalId, """{"type":"Feature","id":"$globalId","properties":{"visits":[{"photo":[{"key":"feature-attachment/landed.jpg"}]}]}}""")

    drain()

    assertFalse("the write landed: its file goes", landed.exists())
    assertTrue("no write names it and the portal lacks it: kept", missing.isFile)
    val kept = blobsLeft().single()
    assertTrue(BlobStates.isStranded(kept.state, kept.failureJson))
  }

  @Test
  fun theSweepLeavesAnUploadedFileAloneWhenThePortalCannotBeAsked() {
    FixtureSession.install(signedIn = true)
    val globalId = UUID.randomUUID().toString()
    val file = seedBlob(globalId, "wait", fieldKey = "visits[0].photo"); val id = lastBlobId
    runBlocking(Dispatchers.IO) { app.db.blobs().setStorage(id, "feature-attachment/wait.jpg", "https://storage.test/wait.jpg", Instant.now().toString()) }
    portal.failNext("/features", 500, method = "GET")

    drain()

    assertTrue(file.isFile)
    val row = blobsLeft().single()
    assertFalse(BlobStates.isStranded(row.state, row.failureJson))
  }

  private fun drain(manual: Boolean = true): SyncResult = runBlocking(Dispatchers.IO) {
    PortalClient("${portal.baseUrl}/api", app.auth, portal.engine()).use { client ->
      QueueDrain(app.db, app.engine.await(), client, app.blobStore, sessionMatches = { true })
        .drain(FixturePortal.Ids.COLLECTION, scope, manual = manual)
    }
  }

  private fun storeFieldAccess(canEdit: Boolean, photosAfterRecord: Boolean = false, ownEditWindow: Boolean = false) = runBlocking(Dispatchers.IO) {
    val access = CollectionFieldAccess(
      listOf(LayerFieldAccess(FixturePortal.Ids.DATA_LAYER, "points", canAdd = true, canEdit = canEdit, canDelete = false)),
      hasOwnEditWindow = ownEditWindow,
      photosAfterRecord = photosAfterRecord,
    )
    app.db.forms().upsert(
      FormEntity(id = CollectionFieldAccess.keyFor(FixturePortal.Ids.COLLECTION, scope), schemaJson = access.encode(), requiredEngineVersion = null, cachedAt = Instant.now().toString()),
    )
  }

  private fun seedInsert(globalId: String, mayHaveReachedServer: Boolean = false, op: String = "insert", properties: String = "{}") = runBlocking(Dispatchers.IO) {
    app.db.queue().upsert(
      QueueEntity(
        id = UUID.randomUUID().toString(),
        collectionId = FixturePortal.Ids.COLLECTION,
        op = op,
        dataLayerId = FixturePortal.Ids.DATA_LAYER,
        layerKey = "points",
        globalId = globalId,
        geometryJson = """{"type":"Point","coordinates":[-122.4,37.77]}""",
        propertiesJson = properties,
        queuedAt = Instant.now().plusSeconds(if (op == "insert") 0 else 5).toString(),
        schemaHash = "fixture",
        syncStatus = "pending",
        mayHaveReachedServer = mayHaveReachedServer,
        failureJson = null,
        lastAttemptAt = null,
        retryCount = null,
        ownerUserId = FixtureTokens.SUBJECT,
        portal = scope.portal,
      ),
    )
  }

  private fun seedBlob(
    globalId: String,
    name: String,
    state: String = BlobStates.PENDING,
    fieldKey: String? = null,
    storedAt: Instant? = null,
    failureJson: String? = null,
  ): java.io.File = runBlocking(Dispatchers.IO) {
    val id = UUID.randomUUID().toString()
    lastBlobId = id
    val file = app.blobStore.newFile(scope, id)
    file.writeBytes(ByteArray(2048) { (it % 251).toByte() } + name.toByteArray())
    app.blobStore.insert(
      BlobEntity(
        id = id,
        collectionId = FixturePortal.Ids.COLLECTION,
        dataLayerId = FixturePortal.Ids.DATA_LAYER,
        layerKey = "points",
        globalId = globalId,
        fieldKey = fieldKey,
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
        storageKey = storedAt?.let { "fixture/earlier-$name" },
        storageUrl = storedAt?.let { "${portal.baseUrl}/storage/public/earlier-$name" },
        failureJson = failureJson,
        storedAt = storedAt?.toString(),
      ),
    )
    file
  }
}
