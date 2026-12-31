// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.Manifest
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.click
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextReplacement
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.unit.dp
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.DraftEntity
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.ui.details.EditDrafts
import org.gratisgis.field.ui.details.FeatureLoader
import org.gratisgis.field.ui.details.FeatureRef
import org.gratisgis.field.ui.details.FeatureResult
import org.gratisgis.field.core.network.PortalClient
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.core.testing.FixtureTokens
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapTestHooks
import org.gratisgis.field.feature.sync.QueueDrain
import org.gratisgis.field.feature.sync.SyncResult
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Tapping a feature on the map opens its details; from there it can be
 * edited, moved or deleted. Each change is queued with the observation
 * it was made against, and the drain sends it to the fixture portal.
 */
@RunWith(AndroidJUnit4::class)
class FeatureEditTest {

  @get:Rule
  val compose = fieldEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  private val portal get() = FixtureSession.portal
  private val ids = FixturePortal.Ids
  private val scope get() = AccountScope(FixtureTokens.SUBJECT, AccountScope.portalKey("${portal.baseUrl}/api"))
  private val flow by lazy { FieldFlow(compose) }
  private val pointsSpec get() = "${ids.DATA_LAYER}/points"

  @Before
  fun grantCamera() {
    InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.CAMERA)
  }

  @After
  fun tearDown() {
    org.gratisgis.field.ui.formcapture.FormLoadHooks.beforeDraftRead = null
    org.gratisgis.field.ui.formcapture.FormLoadHooks.beforeEditOpen = null
    org.gratisgis.field.ui.formcapture.FormLoadHooks.afterDraftRead = null
    org.gratisgis.field.ui.formcapture.FormLoadHooks.beforeTearDownWrite = null
    org.gratisgis.field.ui.formcapture.FormLoadHooks.settleTimeoutMs = 5_000L
    InstrumentationRegistry.getInstrumentation().runOnMainSync { modelStore.clear() }
    // Closing the screen can queue a last write: close it first, then wait for every queued write, then empty the
    // app-wide photo list, which the next test's models would watch.
    scenario?.close()
    runBlocking { EditDrafts.settle() }
    app.photoResults.photos.value.keys.toList().forEach { app.photoResults.clear(it) }
    portal.existingAttachments = 0
    app.useLocationSource(null)
    app.connectivity.setOverride(null)
  }

  private fun openMap(schemaJson: String? = null) {
    FixtureSession.install(signedIn = true)
    flow.useManualLocation()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    if (schemaJson != null) flow.bindForm(schemaJson)
    // Offline for the map only: the drain below needs the portal.
    app.connectivity.setOverride(false)
    flow.openOnMap()
    flow.waitFor(what = "the points drawn") { MapTestHooks.controller?.renderedFeatureCount(pointsSpec)?.let { it > 0 } == true }
  }

  private fun tapFirstPoint() {
    val at = checkNotNull(MapTestHooks.controller!!.screenPointOf(LatLon(38.358, -81.635)))
    compose.onNodeWithTag("map.view").performTouchInput { click(Offset(at.x, at.y)) }
    flow.waitForTag("feature.details")
    flow.waitFor(what = "the feature's rows") { flow.hasTag("feature.row.name") }
  }

  private fun queue(): List<QueueEntity> = runBlocking(Dispatchers.IO) { app.db.queue().forCollection(ids.COLLECTION) }

  private fun drain(): SyncResult = runBlocking(Dispatchers.IO) {
    PortalClient("${portal.baseUrl}/api", app.auth, portal.engine()).use { client ->
      QueueDrain(app.db, app.engine.await(), client, app.blobStore, sessionMatches = { true }).drain(ids.COLLECTION, scope, manual = true)
    }
  }

  private fun editName(text: String) {
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.waitForTag("form.input.name")
    compose.onNodeWithTag("form.input.name").performScrollTo().performTextReplacement(text)
    compose.onNodeWithTag("form.submit").performClick()
    flow.settle()
  }

  private fun soilForm(required: Boolean) = """
    {"schemaVersion":1,"id":"${ids.FORM}","title":"Soil",
     "questions":[{"id":"name","type":"text","label":"Name"},
       {"id":"soil","type":"select-one","label":"Soil","required":$required,"pickListId":"pl1","choices":[]}]}
  """.trimIndent()

  private fun holdPickList() = runBlocking(Dispatchers.IO) {
    app.db.forms().upsert(
      org.gratisgis.field.core.database.FormEntity(
        org.gratisgis.field.feature.sync.PickListRefs.key(scope, "pl1"),
        """{"version":3,"entries":[{"code":"clay","label":"Clay"},{"code":"sand","label":"Sand"}]}""",
        null,
        java.time.Instant.now().toString(),
      ),
    )
  }

  @Test
  fun anEditOfAFormWithAPickListOffersItsChoicesAndSavingWithoutTouchingItSendsNoChangeForIt() {
    openMap(soilForm(required = false))
    holdPickList()
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.waitForTag("form.choice.soil.clay")
    flow.waitForTag("form.choice.soil.sand")
    compose.onNodeWithTag("form.input.name").performScrollTo().performTextReplacement("Pool A renamed")
    compose.onNodeWithTag("form.submit").performClick()
    flow.settle()
    flow.waitFor(what = "the queued update") { queue().any { it.op == "update" } }
    val sent = Json.parseToJsonElement(queue().single { it.op == "update" }.propertiesJson!!).jsonObject
    assertEquals("Pool A renamed", sent["name"]!!.jsonPrimitive.content)
    assertTrue("a question left alone is not part of the update", "soil" !in sent)
  }

  @Test
  fun anEditWhoseRequiredListIsMissingStaysOpenAndSaysTheChangeIsNotSaved() {
    openMap(soilForm(required = true))
    tapFirstPoint()
    editName("Pool A renamed")
    flow.waitForTag("form.message")
    assertTrue("nothing was queued", queue().none { it.op == "update" })
  }

  @Test
  fun aListThatArrivesWhenSavingAnEditIsFilledInPlaceAndTheSaveKeepsTheVersionTheEditBeganOn() {
    openMap(soilForm(required = true))
    tapFirstPoint()
    editName("Pool A renamed")
    flow.waitForTag("form.message")
    portal.pickLists["pl1"] = """{"version":3,"entries":[{"code":"clay","label":"Clay"},{"code":"sand","label":"Sand"}]}"""
    app.connectivity.setOverride(null)
    compose.onNodeWithTag("form.submit").performClick()
    flow.waitForTag("form.choice.soil.clay")
    // The record is not read again: what was typed is still there and the edit still begins on its first version.
    compose.onNodeWithTag("form.input.name").performScrollTo().assertTextContains("Pool A renamed")
    flow.tap("form.choice.soil.clay")
    compose.onNodeWithTag("form.submit").performClick()
    flow.waitFor(what = "the queued update") { queue().any { it.op == "update" } }
    val row = queue().single { it.op == "update" }
    assertEquals("obs-feat-point-1", row.baseObservationId)
    assertTrue(row.propertiesJson!!.contains("clay") && row.propertiesJson!!.contains("Pool A renamed"))
  }

  private fun drafts() = runBlocking(Dispatchers.IO) { app.db.forms().withPrefix("editdraft/") }

  @Test
  fun anUnfinishedEditIsStillThereAfterTheAppClosesAndSavesAgainstTheVersionItBeganOn() {
    openMap()
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.waitForTag("form.input.name")
    compose.onNodeWithTag("form.input.name").performScrollTo().performTextReplacement("Pool A half done")
    flow.waitFor(what = "the draft kept on the phone") { drafts().isNotEmpty() }

    // The app closes with the edit unfinished, and opens again.
    scenario?.close()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.openOnMap()
    flow.waitFor(what = "the points drawn") { MapTestHooks.controller?.renderedFeatureCount(pointsSpec)?.let { it > 0 } == true }
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.waitForTag("form.input.name")
    compose.onNodeWithTag("form.input.name").performScrollTo().assertTextContains("Pool A half done")

    compose.onNodeWithTag("form.submit").performClick()
    flow.settle()
    flow.waitFor(what = "the queued update") { queue().any { it.op == "update" } }
    val row = queue().single { it.op == "update" }
    assertEquals("obs-feat-point-1", row.baseObservationId)
    assertTrue(row.propertiesJson!!.contains("Pool A half done"))
    flow.waitFor(what = "the draft gone once saved") { drafts().isEmpty() }
  }

  @Test
  fun aLongUnfinishedEditIsStillThereAfterTheAppClosesBecauseTheDatabaseKeepsItNotSavedState() {
    openMap()
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.waitForTag("form.input.name")
    // Longer than an edit may be in saved state (30,000 characters): only the database copy can bring it back.
    val long = "Pool A " + "long ".repeat(10_000) + "end of the edit"
    compose.onNodeWithTag("form.input.name").performScrollTo().performTextReplacement(long)
    flow.waitFor(what = "the draft kept on the phone") { drafts().isNotEmpty() }

    scenario?.close()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.openOnMap()
    flow.waitFor(what = "the points drawn") { MapTestHooks.controller?.renderedFeatureCount(pointsSpec)?.let { it > 0 } == true }
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.waitForTag("form.input.name")
    compose.onNodeWithTag("form.input.name").performScrollTo().assertTextContains("end of the edit", substring = true)

    compose.onNodeWithTag("form.submit").performClick()
    flow.settle()
    flow.waitFor(what = "the queued update") { queue().any { it.op == "update" } }
    assertTrue(queue().single { it.op == "update" }.propertiesJson!!.contains("end of the edit"))
  }

  @Test
  fun aPhotoTakenInAnUnfinishedEditIsStillThereAfterTheAppClosesAndGoesWhenSaved() {
    openMap(FieldFlow.NO_PHOTO_FORM)
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.takePhoto("_attachments")
    flow.waitFor(what = "the draft kept on the phone") { drafts().isNotEmpty() }
    assertEquals(BlobStates.HELD, runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single().state)

    // The app closes with the edit unfinished, and opens again: the photo is still held for it.
    scenario?.close()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.openOnMap()
    flow.waitFor(what = "the points drawn") { MapTestHooks.controller?.renderedFeatureCount(pointsSpec)?.let { it > 0 } == true }
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    assertEquals(1, runBlocking(Dispatchers.IO) { app.db.blobs().all() }.size)
    assertEquals(BlobStates.HELD, runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single().state)

    compose.onNodeWithTag("form.submit").performClick()
    flow.waitFor(what = "the photo released to be sent") { runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single().state != BlobStates.HELD }
    flow.waitFor(what = "the draft gone once saved") { drafts().isEmpty() }
  }

  /** Makes an unfinished edit with one photo, closes the app, and returns the record's reference. */
  private fun leaveAnEditWithAPhoto(): FeatureRef {
    openMap(FieldFlow.NO_PHOTO_FORM)
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.takePhoto("_attachments")
    flow.waitFor(what = "the draft kept on the phone") { drafts().isNotEmpty() }
    scenario?.close()
    scenario = null
    // The first screen's last writes are still queued: wait for them, so none lands after a test changes the row.
    runBlocking { EditDrafts.settle() }
    return FeatureRef(ids.COLLECTION, ids.DATA_LAYER, "points", drafts().single().id.substringAfterLast('/'))
  }

  private fun reopenTheEditOfAnUnreadableDraft(brokenAs: (String) -> String = { "not an edit, but it names $it" }): Pair<org.gratisgis.field.core.database.BlobEntity, String> {
    leaveAnEditWithAPhoto()
    val photo = runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single()
    val row = drafts().single()
    val broken = brokenAs(photo.id)
    runBlocking(Dispatchers.IO) { app.db.forms().upsert(row.copy(schemaJson = broken)) }
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.openOnMap()
    flow.waitFor(what = "the points drawn") { MapTestHooks.controller?.renderedFeatureCount(pointsSpec)?.let { it > 0 } == true }
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.waitForTag("form.message")
    // A setup that went wrong fails here, plainly, and does not look like a save that damaged the row.
    assertEquals("the broken row is there before anything is typed", broken, drafts().single().schemaJson)
    return photo to broken
  }

  @Test
  fun aSaveLeavesTheFilesOfAKeptEditThatCannotBeReadHeldAndUnsent() = saveBesideAnUnreadableEdit { "not an edit, but it names $it" }

  @Test
  fun aSaveBesideAnEmptyKeptEditLeavesItsFilesHeld() = saveBesideAnUnreadableEdit { "" }

  @Test
  fun aSaveBesideAKeptEditCutOffInsideAFileIdLeavesItsFilesHeld() = saveBesideAnUnreadableEdit { """{"edit":"{\"photos\":{\"_attachments\":[\"${it.dropLast(6)}""" }

  private fun saveBesideAnUnreadableEdit(brokenAs: (String) -> String) {
    val (photo, broken) = reopenTheEditOfAnUnreadableDraft(brokenAs)
    flow.waitForTag("form.input.name")
    compose.onNodeWithTag("form.input.name").performScrollTo().performTextReplacement("Pool A renamed")
    compose.onNodeWithTag("form.submit").performClick()
    flow.settle()
    flow.waitFor(what = "the queued update") { queue().any { it.op == "update" } }
    assertEquals(BlobStates.HELD, runBlocking(Dispatchers.IO) { app.db.blobs().get(photo.id) }?.state)
    assertEquals("the unreadable row is untouched by a save", broken, drafts().single().schemaJson)
  }

  @Test
  fun aConfirmedDiscardRemovesAKeptEditThatCannotBeReadAndItsFiles() {
    val (photo, _) = reopenTheEditOfAnUnreadableDraft()
    // Back asks first, and a cancel changes nothing.
    compose.onNodeWithTag("form.back").performClick()
    flow.waitForTag("edit.discard.dialog")
    flow.tap("edit.discard.cancel")
    assertEquals(1, drafts().size)
    compose.onNodeWithTag("form.back").performClick()
    flow.waitForTag("edit.discard.dialog")
    flow.tap("edit.discard.confirm")
    flow.waitFor(what = "the kept edit removed") { drafts().isEmpty() }
    assertEquals(null, runBlocking(Dispatchers.IO) { app.db.blobs().get(photo.id) })
  }

  @Test
  fun aRecordThatDoesNotLoadKeepsItsKeptEditUnlessThePortalSaysItIsGone() {
    val ref = leaveAnEditWithAPhoto()
    val loader = FeatureLoader(app)

    // The download was removed: the phone has no such record, which is not the same as the portal deleting it.
    val layers = runBlocking(Dispatchers.IO) { app.db.layers().forCollection(ids.COLLECTION) }
    runBlocking(Dispatchers.IO) { app.db.layers().deleteForCollection(ids.COLLECTION) }
    assertEquals(FeatureResult.Gone, runBlocking { loader.loadResult(ref) })
    assertEquals(1, drafts().size)
    runBlocking(Dispatchers.IO) { app.db.layers().upsertAll(layers) }

    // A collection drawn live: no answer is no answer, and only the portal's own "not there" is a deletion.
    val collection = runBlocking(Dispatchers.IO) { app.db.collections().get(ids.COLLECTION) }!!
    runBlocking(Dispatchers.IO) {
      app.db.features().deleteForCollection(ids.COLLECTION)
      app.db.collections().upsert(collection.copy(downloadedAt = null))
    }
    app.connectivity.setOverride(true)
    portal.networkDown = true
    assertEquals(FeatureResult.Unreachable, runBlocking { loader.loadResult(ref) })
    portal.networkDown = false
    assertEquals(FeatureResult.Deleted, runBlocking { loader.loadResult(ref) })
    assertEquals("none of that removes the kept edit", 1, drafts().size)
  }

  @Test
  fun anotherPersonOnTheSamePhoneHasTheirOwnKeptEdit() {
    val ref = FeatureRef(ids.COLLECTION, ids.DATA_LAYER, "points", "g1")
    assertTrue(EditDrafts.key(scope, ref) != EditDrafts.key(AccountScope("someone-else", scope.portal), ref))
    assertTrue(EditDrafts.key(scope, ref) != EditDrafts.key(AccountScope(scope.userId, AccountScope.portalKey("https://other.example/api")), ref))
    assertTrue(EditDrafts.key(scope, ref).startsWith(org.gratisgis.field.core.database.EditDraftKeys.prefix(scope, ids.COLLECTION)))
  }

  @Test
  fun anEditThatIsDiscardedLeavesNoDraft() {
    openMap()
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.waitForTag("form.input.name")
    compose.onNodeWithTag("form.input.name").performScrollTo().performTextReplacement("Pool A thrown away")
    flow.waitFor(what = "the draft kept on the phone") { drafts().isNotEmpty() }
    flow.tap("form.back")
    flow.waitForTag("edit.discard.dialog")
    flow.tap("edit.discard.confirm")
    flow.waitFor(what = "the draft removed") { drafts().isEmpty() }
  }

  @Test
  fun editingAnAttributeQueuesAnUpdateAgainstTheObservationAndTheDrainSendsIt() {
    openMap()
    Screenshots.captureScreen("map-styled-layers")
    tapFirstPoint()
    Screenshots.captureScreen("feature-details")
    editName("Pool A renamed")
    flow.waitFor(what = "the queued update") { queue().any { it.op == "update" } }
    val row = queue().single { it.op == "update" }
    assertEquals("feat-point-1", row.globalId)
    assertEquals("obs-feat-point-1", row.baseObservationId)
    assertTrue(row.propertiesJson!!.contains("Pool A renamed"))

    app.connectivity.setOverride(null)
    val result = drain()
    assertEquals(1, result.synced)
    // The drain checks first (checkOnly), then writes.
    val patch = portal.requests.last { it.method == "PATCH" }
    assertEquals(2, portal.requests.count { it.method == "PATCH" })
    assertTrue(patch.path.endsWith("/features/feat-point-1"))
    assertEquals("the server enforces the own-edit window from this header", ids.COLLECTION, patch.dataCollectionId)
    assertTrue(patch.body!!.contains("obs-feat-point-1"))
    assertTrue(patch.body!!.contains("Pool A renamed"))
    assertTrue(queue().isEmpty())
  }

  @Test
  fun anUpdateHoldingTheStandInForATooLargePictureIsNeverSentAndStaysInTheOutboxWithAReason() {
    openMap()
    app.connectivity.setOverride(null)
    val marker = org.gratisgis.field.core.engine.OversizedInline.MARKER
    // The stand-in sits inside an entry of a repeat, where a diff of top-level keys would carry it along.
    val props = """{"name":"Pool A","rows":[{"s":"$marker"},{"s":"data:image/png;base64,AAAA"}]}"""
    runBlocking(Dispatchers.IO) {
      app.db.queue().upsert(
        QueueEntity(
          id = "marker-row", collectionId = ids.COLLECTION, op = "update", dataLayerId = ids.DATA_LAYER, layerKey = "points",
          globalId = "feat-point-1", geometryJson = null, propertiesJson = props, queuedAt = "2026-12-26T08:00:00Z",
          schemaHash = "fixture", syncStatus = "pending", failureJson = null, lastAttemptAt = null, retryCount = null,
          ownerUserId = scope.userId, baseObservationId = "obs-feat-point-1", portal = scope.portal,
        ),
      )
    }
    drain()
    assertTrue("nothing was sent", portal.requests.none { it.method == "PATCH" })
    val row = queue().single { it.id == "marker-row" }
    assertTrue(row.failureJson!!.contains("sync.sketchTooLarge"))
    assertEquals("rejected", row.syncStatus)
  }

  @Test
  fun anUpdateWithTheStandInAsAWholeAnswerSendsTheOtherAnswersAndLeavesThatOneOut() {
    openMap()
    app.connectivity.setOverride(null)
    val marker = org.gratisgis.field.core.engine.OversizedInline.MARKER
    runBlocking(Dispatchers.IO) {
      app.db.queue().upsert(
        QueueEntity(
          id = "marker-top", collectionId = ids.COLLECTION, op = "update", dataLayerId = ids.DATA_LAYER, layerKey = "points",
          globalId = "feat-point-1", geometryJson = null, propertiesJson = """{"name":"Pool B","sketch":"$marker"}""",
          queuedAt = "2026-12-26T08:00:00Z", schemaHash = "fixture", syncStatus = "pending", failureJson = null,
          lastAttemptAt = null, retryCount = null, ownerUserId = scope.userId, baseObservationId = "obs-feat-point-1", portal = scope.portal,
        ),
      )
    }
    drain()
    val patch = portal.requests.last { it.method == "PATCH" }
    assertTrue(patch.body!!.contains("Pool B"))
    assertTrue("the stand-in never leaves the phone", !patch.body!!.contains(marker) && !patch.body!!.contains("sketch"))
    assertTrue(queue().none { it.id == "marker-top" })
  }

  @Test
  fun aSentCaptureStaysOnTheMapAndIsNeverInNeitherTheQueueNorTheCache() {
    openMap()
    val before = MapTestHooks.controller!!.renderedFeatureCount(pointsSpec) ?: 0
    val globalId = java.util.UUID.randomUUID().toString()
    runBlocking(Dispatchers.IO) {
      val queued = org.gratisgis.field.feature.sync.FeatureQueue(app.db, app.engine.await()).enqueue(
        org.gratisgis.field.feature.sync.FeatureEdit(
          collectionId = ids.COLLECTION,
          op = "insert",
          dataLayerId = ids.DATA_LAYER,
          layerKey = "points",
          globalId = globalId,
          geometry = kotlinx.serialization.json.buildJsonObject {
            put("type", kotlinx.serialization.json.JsonPrimitive("Point"))
            put("coordinates", kotlinx.serialization.json.buildJsonArray {
              add(kotlinx.serialization.json.JsonPrimitive(-81.636))
              add(kotlinx.serialization.json.JsonPrimitive(38.359))
            })
          },
          properties = kotlinx.serialization.json.buildJsonObject { put("name", kotlinx.serialization.json.JsonPrimitive("Offline capture")) },
          schemaHash = "fixture",
          ownerUserId = scope.userId,
          portal = scope.portal,
        ),
      )
      assertTrue(queued is org.gratisgis.field.feature.sync.EnqueueResult.Queued)
    }
    flow.waitFor(what = "the queued capture drawn") { MapTestHooks.controller?.renderedFeatureCount(pointsSpec)?.let { it > before } == true }

    // While the app waits on the portal for the server's copy, the sent feature has to be in the queue or the
    // cache: a map reload at that moment must find it somewhere. The lookup is held on this thread, so the check
    // is not a race.
    val gaps = java.util.concurrent.CopyOnWriteArrayList<String>()
    portal.onEntityLookup = { id ->
      if (id == globalId) runBlocking(Dispatchers.IO) {
        val queued = app.db.queue().forCollection(ids.COLLECTION).any { it.globalId == globalId }
        val cached = app.db.features().get(ids.COLLECTION, ids.DATA_LAYER, "points", globalId) != null
        if (!queued && !cached) gaps.add("queue row gone, no cached copy")
      }
    }
    app.connectivity.setOverride(true)
    val result = drain()
    assertEquals(1, result.synced)

    assertTrue("a send left the feature in neither the queue nor the cache: $gaps", gaps.isEmpty())
    assertNotNull(runBlocking(Dispatchers.IO) { app.db.features().get(ids.COLLECTION, ids.DATA_LAYER, "points", globalId) })
    flow.waitFor(what = "the sent capture still drawn") { MapTestHooks.controller?.renderedFeatureCount(pointsSpec)?.let { it > before } == true }
  }

  @Test
  fun theMapReadsItsLayersAgainWhenTheQueueChanges() {
    openMap()
    val before = MapTestHooks.controller!!.renderedFeatureCount(pointsSpec) ?: 0
    val globalId = java.util.UUID.randomUUID().toString()
    runBlocking(Dispatchers.IO) {
      val queued = org.gratisgis.field.feature.sync.FeatureQueue(app.db, app.engine.await()).enqueue(
        org.gratisgis.field.feature.sync.FeatureEdit(
          collectionId = ids.COLLECTION,
          op = "insert",
          dataLayerId = ids.DATA_LAYER,
          layerKey = "points",
          globalId = globalId,
          geometry = kotlinx.serialization.json.buildJsonObject {
            put("type", kotlinx.serialization.json.JsonPrimitive("Point"))
            put("coordinates", kotlinx.serialization.json.buildJsonArray {
              add(kotlinx.serialization.json.JsonPrimitive(-81.636))
              add(kotlinx.serialization.json.JsonPrimitive(38.359))
            })
          },
          properties = kotlinx.serialization.json.buildJsonObject { put("name", kotlinx.serialization.json.JsonPrimitive("Queued")) },
          schemaHash = "fixture",
          ownerUserId = scope.userId,
          portal = scope.portal,
        ),
      )
      assertTrue(queued is org.gratisgis.field.feature.sync.EnqueueResult.Queued)
    }
    flow.waitFor(what = "the queued capture drawn") { MapTestHooks.controller?.renderedFeatureCount(pointsSpec)?.let { it > before } == true }
    // The row leaves the queue without any screen touching the map (what a send does): the map has to follow.
    runBlocking(Dispatchers.IO) {
      val row = app.db.queue().forCollection(ids.COLLECTION).single { it.globalId == globalId }
      app.db.queue().delete(ids.COLLECTION, row.id)
    }
    flow.waitFor(what = "the map reading the queue again") { MapTestHooks.controller?.renderedFeatureCount(pointsSpec) == before }
  }

  @Test
  fun editIsAFullFingerHighAndDeleteIsApartBelowIt() {
    openMap()
    tapFirstPoint()
    flow.waitForTag("feature.edit")
    val edit = compose.onNodeWithTag("feature.edit").getBoundsInRoot()
    val delete = compose.onNodeWithTag("feature.delete").getBoundsInRoot()
    assertTrue("Edit is at least 56dp tall, was ${edit.bottom - edit.top}", edit.bottom - edit.top >= 56.dp)
    assertTrue("Delete sits below Edit, not beside it", delete.top >= edit.bottom)
  }

  @Test
  fun deletingAFeatureAsksFirstThenQueuesADeleteTheDrainSends() {
    openMap()
    tapFirstPoint()
    flow.tap("feature.delete")
    flow.waitForTag("feature.delete.dialog")
    // Cancel leaves everything as it was.
    flow.tap("feature.delete.cancel")
    assertTrue(queue().isEmpty())
    flow.tap("feature.delete")
    flow.tap("feature.delete.confirm")
    flow.waitFor(what = "the queued delete") { queue().any { it.op == "delete" } }
    assertEquals("obs-feat-point-1", queue().single { it.op == "delete" }.baseObservationId)
    // A queued delete takes the feature off the map at once.
    flow.waitFor(what = "the point to leave the map") { MapTestHooks.controller?.renderedFeatureCount(pointsSpec) == 0 }

    app.connectivity.setOverride(null)
    assertEquals(1, drain().synced)
    assertEquals(2, portal.requests.count { it.method == "DELETE" })
    assertTrue(portal.requests.last { it.method == "DELETE" }.body!!.contains("obs-feat-point-1"))
  }

  @Test
  fun movingAPointQueuesTheNewGeometry() {
    openMap()
    tapFirstPoint()
    flow.tap("feature.move")
    flow.waitForTag("move.panel")
    flow.tap("move.here")
    flow.tap("move.done")
    flow.waitFor(what = "the queued move") { queue().any { it.op == "update" } }
    val row = queue().single { it.op == "update" }
    assertNotNull(row.geometryJson)
    assertEquals("obs-feat-point-1", row.baseObservationId)
    val coords = Json.parseToJsonElement(row.geometryJson!!).jsonObject["coordinates"]!!.jsonArray
    assertTrue("the point moved off its old place", coords[0].jsonPrimitive.content.toDouble() != -81.635 || coords[1].jsonPrimitive.content.toDouble() != 38.358)
    app.connectivity.setOverride(null)
    assertEquals(1, drain().synced)
    assertTrue(portal.requests.last { it.method == "PATCH" }.body!!.contains("geometry"))
  }

  @Test
  fun aConflictLandsInTheOutboxAsRejected() {
    openMap()
    tapFirstPoint()
    editName("Mine")
    flow.waitFor(what = "the queued update") { queue().any { it.op == "update" } }
    portal.conflictNext(
      "feat-point-1",
      """{"type":"Feature","geometry":{"type":"Point","coordinates":[-81.635,38.358]},"properties":{"_global_id":"feat-point-1","_observation_id":"obs-theirs","name":"Theirs"}}""",
    )
    app.connectivity.setOverride(null)
    drain()
    val row = queue().single { it.op == "update" }
    assertEquals("rejected", row.syncStatus)
    assertNotNull(row.failureJson)
    assertTrue(row.failureJson!!.contains("Theirs") || row.failureJson!!.contains("conflict"))
  }

  @Test
  fun anUpdateWithANewPhotoUploadsItBeforeThePatchWhichCarriesTheDescriptor() {
    openMap(FieldFlow.PHOTO_FORM)
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.takePhoto()
    compose.onNodeWithTag("form.submit").performClick()
    flow.waitFor(what = "the queued update") { queue().any { it.op == "update" } }
    val held = runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single()
    assertEquals("released with the update", BlobStates.PENDING, held.state)

    app.connectivity.setOverride(null)
    val result = drain()
    assertEquals(1, result.synced)
    val steps = portal.requests
      .filter { "presign-upload" in it.path || "/storage/upload/" in it.path || it.method == "PATCH" }
      .map { it.method to if (it.path.endsWith("presign-upload")) "presign" else if (it.method == "PATCH") "patch" else "put" }
    assertEquals(listOf("POST" to "presign", "PUT" to "put", "PATCH" to "patch", "PATCH" to "patch"), steps)
    for (put in portal.requests.filter { it.method == "PUT" }) assertNull(put.authorization)
    assertTrue(portal.requests.last { it.method == "PATCH" }.body!!.contains("fixture/1"))
    assertTrue("the photo file is gone once the update landed", runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty())
  }

  /**
   * The file's row is saved a moment before the answer takes it in. A submit in between sees no change and is
   * answered with "no changes" instead of queueing the update, so the test waits for the answer itself.
   */
  private fun waitForTheAnswerToHold(vm: org.gratisgis.field.ui.details.FeatureEditViewModel, question: String) {
    flow.waitFor(what = "the answer to $question to hold the new file") {
      val id = runBlocking(Dispatchers.IO) { app.db.blobs().all() }.singleOrNull()?.id
      id != null && vm.state.value.snapshot.response[question].toString().contains(id)
    }
  }

  @Test
  fun aSignatureAddedInAnEditIsReleasedWithTheUpdateInsteadOfLeftToTheWeb() {
    openMap(FieldFlow.FILES_FORM)
    val vm = openEditModel(null)
    vm.saveSignature("sig", byteArrayOf(1, 2, 3))
    flow.waitFor(what = "the signature to be held") { runBlocking(Dispatchers.IO) { app.db.blobs().all() }.size == 1 }
    waitForTheAnswerToHold(vm, "sig")
    val held = runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single()
    assertEquals("sig", held.fieldKey)
    assertEquals(BlobStates.HELD, held.state)
    assertTrue(vm.isDirty())

    var done = false
    vm.submit { done = true }
    flow.waitFor(what = "the queued update") { done && queue().any { it.op == "update" } }
    assertEquals("released with the update", BlobStates.PENDING, runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single().state)
  }

  @Test
  fun signingAgainReplacesTheSignatureTheRecordHeld() {
    openMap(FieldFlow.FILES_FORM)
    runBlocking(Dispatchers.IO) {
      val row = app.db.features().get(ids.COLLECTION, ids.DATA_LAYER, "points", "feat-point-1")!!
      val feature = Json.parseToJsonElement(row.featureJson).jsonObject.toMutableMap()
      val props = (feature["properties"] as? JsonObject).orEmpty().toMutableMap()
      props["sig"] = Json.parseToJsonElement("""[{"key":"old/sig.png","url":"https://x/old/sig.png","name":"signature.png"}]""")
      feature["properties"] = JsonObject(props)
      app.db.features().insertAll(listOf(row.copy(featureJson = JsonObject(feature).toString())))
    }
    val vm = openEditModel(null)
    vm.saveSignature("sig", byteArrayOf(9, 9))
    flow.waitFor(what = "the new signature to be held") { runBlocking(Dispatchers.IO) { app.db.blobs().all() }.size == 1 }
    waitForTheAnswerToHold(vm, "sig")
    var done = false
    vm.submit { done = true }
    flow.waitFor(what = "the queued update") { done && queue().any { it.op == "update" } }
    app.connectivity.setOverride(null)
    drain()
    val patch = portal.requests.last { it.method == "PATCH" }.body!!
    assertTrue("the new signature is sent: $patch", patch.contains("\"key\":\"fixture/"))
    assertTrue("the old signature is not sent again, so the web shows the new one", !patch.contains("old/sig.png"))
  }

  @Test
  fun filesTheRecordAlreadyHoldsAreListedAndCanBeTakenOffIt() {
    openMap(FieldFlow.FILES_FORM)
    runBlocking(Dispatchers.IO) {
      val row = app.db.features().get(ids.COLLECTION, ids.DATA_LAYER, "points", "feat-point-1")!!
      val feature = Json.parseToJsonElement(row.featureJson).jsonObject.toMutableMap()
      val props = (feature["properties"] as? JsonObject).orEmpty().toMutableMap()
      props["doc"] = Json.parseToJsonElement(
        """[{"key":"keep/a.pdf","url":"https://x/keep/a.pdf","name":"a.pdf"},{"key":"drop/b.pdf","url":"https://x/drop/b.pdf","name":"b.pdf"}]""",
      )
      feature["properties"] = JsonObject(props)
      app.db.features().insertAll(listOf(row.copy(featureJson = JsonObject(feature).toString())))
    }
    val vm = openEditModel(null)
    assertEquals(listOf("a.pdf", "b.pdf"), vm.state.value.storedFiles["doc"])
    assertTrue(!vm.isDirty())

    vm.removeStored("doc", 1)
    flow.waitFor(what = "the file to leave the list") { vm.state.value.storedFiles["doc"] == listOf("a.pdf") }
    assertTrue(vm.isDirty())
    var done = false
    vm.submit { done = true }
    flow.waitFor(what = "the queued update") { done && queue().any { it.op == "update" } }

    app.connectivity.setOverride(null)
    drain()
    val patch = portal.requests.last { it.method == "PATCH" }.body!!
    assertTrue("the file that stays is sent: $patch", patch.contains("keep/a.pdf"))
    assertTrue("the removed file is not: $patch", !patch.contains("drop/b.pdf"))
  }

  @Test
  fun aRemovedStoredFileStaysRemovedWhenTheEditIsRestoredAfterAKill() {
    openMap(FieldFlow.FILES_FORM)
    runBlocking(Dispatchers.IO) {
      val row = app.db.features().get(ids.COLLECTION, ids.DATA_LAYER, "points", "feat-point-1")!!
      val feature = Json.parseToJsonElement(row.featureJson).jsonObject.toMutableMap()
      val props = (feature["properties"] as? JsonObject).orEmpty().toMutableMap()
      props["doc"] = Json.parseToJsonElement(
        """[{"key":"keep/a.pdf","url":"https://x/keep/a.pdf","name":"a.pdf"},{"key":"drop/b.pdf","url":"https://x/drop/b.pdf","name":"b.pdf"}]""",
      )
      feature["properties"] = JsonObject(props)
      app.db.features().insertAll(listOf(row.copy(featureJson = JsonObject(feature).toString())))
    }
    // What the edit saved after the person removed b.pdf: the answer holds only a.pdf.
    val saved = """{"answers":{"doc":[{"key":"keep/a.pdf","url":"https://x/keep/a.pdf","name":"a.pdf"}]},"photos":{},"attachments":[]}"""
    val vm = openEditModel(saved)
    assertEquals("the removed file does not come back", listOf("a.pdf"), vm.state.value.storedFiles["doc"])
    var done = false
    vm.submit { done = true }
    flow.waitFor(what = "the queued update") { done && queue().any { it.op == "update" } }
    app.connectivity.setOverride(null)
    drain()
    val patch = portal.requests.last { it.method == "PATCH" }.body!!
    assertTrue("what stays is sent: $patch", patch.contains("keep/a.pdf"))
    assertTrue("the removed file is not: $patch", !patch.contains("drop/b.pdf"))
  }

  @Test
  fun photosAddedToAnExistingRecordGoUpAsAttachmentsWithNoPatch() {
    openMap(FieldFlow.NO_PHOTO_FORM)
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.takePhoto("_attachments")
    compose.onNodeWithTag("form.submit").performClick()
    flow.waitFor(what = "the photo released") {
      runBlocking(Dispatchers.IO) { app.db.blobs().all() }.singleOrNull()?.state == BlobStates.PENDING
    }
    val held = runBlocking(Dispatchers.IO) { app.db.blobs().all() }.single()
    assertNull("a record photo belongs to no question", held.fieldKey)
    assertTrue("a photo alone changes no property, so no update is queued", queue().none { it.op == "update" })

    app.connectivity.setOverride(null)
    drain()
    assertTrue("sent as an attachment of the existing feature", portal.requestsTo("/features/feat-point-1/attachments").isNotEmpty())
    assertTrue(portal.requests.none { it.method == "PATCH" })
    assertTrue(runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty())
  }

  @Test
  fun theEditPhotosSectionCountsThePhotosTheRecordAlreadyHasOnTheServer() {
    portal.existingAttachments = 3
    openMap(FieldFlow.NO_PHOTO_FORM)
    // The count needs the portal, as it does on a phone with signal.
    app.connectivity.setOverride(true)
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.waitForTag("form.attachments.existing")
    compose.onNodeWithTag("form.attachments.existing").assertTextContains("3", substring = true)
    assertTrue("the section does not claim there are none", compose.onAllNodesWithText("No photos yet", substring = true).fetchSemanticsNodes().isEmpty())
  }

  @Test
  fun aPhotoTheRecordAlreadyHasCanBeDeletedFromTheEditForm() {
    portal.existingAttachments = 2
    openMap(FieldFlow.NO_PHOTO_FORM)
    app.connectivity.setOverride(true)
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.waitForTag("form.attachments.existing.delete.att-1")
    flow.tap("form.attachments.existing.delete.att-1")
    flow.tap("form.attachments.existing.delete.confirm")
    compose.waitUntil(5_000) { compose.onAllNodesWithTag("form.attachments.existing.delete.att-1").fetchSemanticsNodes().isEmpty() }
    compose.onNodeWithTag("form.attachments.existing").assertTextContains("1", substring = true)
    val queued = runBlocking(Dispatchers.IO) { app.db.attachmentDeletes().forCollection(ids.COLLECTION) }
    // Waiting in the queue, or already sent if a background drain got there first.
    assertTrue(queued.map { it.id } == listOf("att-1") || portal.requests.any { it.method == "DELETE" && it.path.endsWith("/attachments/att-1") })
  }

  private fun heldAttachment(): String = runBlocking(Dispatchers.IO) {
    val id = java.util.UUID.randomUUID().toString()
    val file = app.blobStore.newFile(scope, id).also { it.writeBytes(ByteArray(64)) }
    app.blobStore.insert(
      org.gratisgis.field.core.database.BlobEntity(
        id = id, collectionId = ids.COLLECTION, dataLayerId = ids.DATA_LAYER, layerKey = "points", globalId = "feat-point-1",
        fieldKey = null, fileName = "held.jpg", mimeType = "image/jpeg", sizeBytes = file.length(), filePath = file.absolutePath,
        capturedAt = "2026-12-05T10:00:00Z", ownerUserId = FixtureTokens.SUBJECT, portal = scope.portal,
        state = BlobStates.HELD, retryCount = 0, lastAttemptAt = null, storageKey = null, storageUrl = null, failureJson = null, storedAt = null,
      ),
    )
    id
  }

  /**
   * Edit models made by these tests live in a store that is cleared after each test. One that stayed alive would go on
   * watching the app-wide photo list and write its own kept edit for the same record when a later test adds a photo.
   */
  private val modelStore = androidx.lifecycle.ViewModelStore()

  private fun openEditModel(restored: String?): org.gratisgis.field.ui.details.FeatureEditViewModel {
    lateinit var vm: org.gratisgis.field.ui.details.FeatureEditViewModel
    InstrumentationRegistry.getInstrumentation().runOnMainSync {
      val factory = object : androidx.lifecycle.ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : androidx.lifecycle.ViewModel> create(modelClass: Class<T>): T =
          org.gratisgis.field.ui.details.FeatureEditViewModel(
            app,
            org.gratisgis.field.ui.details.FeatureRef(ids.COLLECTION, ids.DATA_LAYER, "points", "feat-point-1"),
            restored,
          ) as T
      }
      vm = androidx.lifecycle.ViewModelProvider(modelStore, factory)[org.gratisgis.field.ui.details.FeatureEditViewModel::class.java]
    }
    flow.waitFor(what = "the edit form to load") { !vm.state.value.busy && vm.state.value.model != null }
    return vm
  }

  @Test
  fun anEditRestoredAfterAKillComesBackWithItsAnswersAndKeepsItsPhoto() {
    openMap(FieldFlow.NO_PHOTO_FORM)
    val held = heldAttachment()
    val saved = """{"answers":{"name":"Typed before the kill"},"photos":{},"attachments":["$held"]}"""

    val vm = openEditModel(saved)

    assertEquals("Typed before the kill", vm.state.value.snapshot.response["name"]!!.jsonPrimitive.content)
    assertTrue("a restored edit counts as touched", vm.isDirty())
    assertEquals(listOf(held), vm.state.value.attachments)
    assertTrue("the photo taken in the edit is kept", runBlocking(Dispatchers.IO) { app.db.blobs().get(held) } != null)
  }

  @Test
  fun aSecondSubmitWhileTheFirstIsRunningSendsNothingMore() {
    openMap(FieldFlow.NO_PHOTO_FORM)
    val vm = openEditModel(null)
    vm.setAnswer("name", kotlinx.serialization.json.JsonPrimitive("Said twice"), "Said twice")
    flow.waitFor(what = "the answer to be taken") { vm.state.value.snapshot.response["name"]?.jsonPrimitive?.content == "Said twice" }
    // Voice "done" said twice calls submit twice, with no button between them.
    val done = java.util.concurrent.atomic.AtomicInteger(0)
    InstrumentationRegistry.getInstrumentation().runOnMainSync {
      vm.submit { done.incrementAndGet() }
      vm.submit { done.incrementAndGet() }
    }
    flow.waitFor(what = "the update queued") { queue().any { it.op == "update" } }
    Thread.sleep(1_500)
    assertEquals("the second submit is turned away, so done runs once", 1, done.get())
    assertEquals("one update, not two", 1, queue().count { it.op == "update" })
  }

  @Test
  fun aSecondSubmitWhileTheFirstIsRunningSendsNoSecondCopyOfANewRecord() {
    openMap(FieldFlow.NO_PHOTO_FORM)
    val layer = runBlocking(Dispatchers.IO) { app.db.layers().get(ids.COLLECTION, ids.DATA_LAYER, "points") }!!
    val point = kotlinx.serialization.json.buildJsonObject {
      put("type", kotlinx.serialization.json.JsonPrimitive("Point"))
      put("coordinates", kotlinx.serialization.json.JsonArray(listOf(kotlinx.serialization.json.JsonPrimitive(-81.636), kotlinx.serialization.json.JsonPrimitive(38.359))))
    }
    lateinit var vm: org.gratisgis.field.ui.formcapture.FormCaptureViewModel
    InstrumentationRegistry.getInstrumentation().runOnMainSync {
      val factory = object : androidx.lifecycle.ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : androidx.lifecycle.ViewModel> create(modelClass: Class<T>): T =
          org.gratisgis.field.ui.formcapture.FormCaptureViewModel(app, ids.COLLECTION, layer.boundFormItemId, layer, null, point) as T
      }
      vm = androidx.lifecycle.ViewModelProvider(modelStore, factory)[org.gratisgis.field.ui.formcapture.FormCaptureViewModel::class.java]
    }
    flow.waitFor(what = "the form to load") { !vm.state.value.busy && vm.state.value.model != null }
    vm.setAnswer("name", kotlinx.serialization.json.JsonPrimitive("Said twice"), "Said twice")
    flow.waitFor(what = "the answer to be taken") { vm.state.value.snapshot.response["name"]?.jsonPrimitive?.content == "Said twice" }
    val done = java.util.concurrent.atomic.AtomicInteger(0)
    InstrumentationRegistry.getInstrumentation().runOnMainSync {
      vm.submit({ done.incrementAndGet() })
      vm.submit({ done.incrementAndGet() })
    }
    flow.waitFor(what = "the insert queued") { queue().any { it.op == "insert" } }
    Thread.sleep(1_500)
    assertEquals("the second submit is turned away, so done runs once", 1, done.get())
    assertEquals("one new record, not two", 1, queue().count { it.op == "insert" })
  }

  // A saved draft being opened: nothing may write the empty form over it while it is read.

  private val twoQuestionForm = """
    {"schemaVersion":1,"id":"${FixturePortal.Ids.FORM}","title":"Two questions",
     "questions":[{"id":"name","type":"text","label":"Name"},{"id":"note","type":"text","label":"Note"}]}
  """.trimIndent()

  private fun captureModel(
    draftId: String?,
    resume: Boolean = false,
    withPlace: Boolean = true,
    storeKey: String? = null,
  ): org.gratisgis.field.ui.formcapture.FormCaptureViewModel {
    val layer = runBlocking(Dispatchers.IO) { app.db.layers().get(ids.COLLECTION, ids.DATA_LAYER, "points") }!!
    val point = kotlinx.serialization.json.buildJsonObject {
      put("type", kotlinx.serialization.json.JsonPrimitive("Point"))
      put("coordinates", kotlinx.serialization.json.JsonArray(listOf(kotlinx.serialization.json.JsonPrimitive(-81.636), kotlinx.serialization.json.JsonPrimitive(38.359))))
    }
    lateinit var vm: org.gratisgis.field.ui.formcapture.FormCaptureViewModel
    InstrumentationRegistry.getInstrumentation().runOnMainSync {
      val factory = object : androidx.lifecycle.ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : androidx.lifecycle.ViewModel> create(modelClass: Class<T>): T =
          org.gratisgis.field.ui.formcapture.FormCaptureViewModel(app, ids.COLLECTION, layer.boundFormItemId, layer, draftId, if (withPlace) point else null, resumeDraft = resume) as T
      }
      val provider = androidx.lifecycle.ViewModelProvider(modelStore, factory)
      vm = if (storeKey == null) provider[org.gratisgis.field.ui.formcapture.FormCaptureViewModel::class.java]
      else provider[storeKey, org.gratisgis.field.ui.formcapture.FormCaptureViewModel::class.java]
    }
    return vm
  }

  private fun storedDraft(id: String): String? = runBlocking(Dispatchers.IO) { app.db.drafts().get(id) }?.responseJson

  /** A draft with "Stream A" in its name, stored and with no form open on it. Returns its id. */
  private fun aSavedDraft(): String {
    val vm = captureModel(null)
    flow.waitFor(what = "the form to load") { !vm.state.value.busy && vm.state.value.model != null }
    vm.setAnswer("name", kotlinx.serialization.json.JsonPrimitive("Stream A"), "Stream A")
    val id = vm.state.value.draftId
    flow.waitFor(what = "the draft to be stored") { storedDraft(id)?.contains("Stream A") == true }
    InstrumentationRegistry.getInstrumentation().runOnMainSync { modelStore.clear() }
    runBlocking { EditDrafts.settle() }
    return id
  }

  /** Reopen [draftId] with its load held at the point where the draft has not been read yet; [during] runs while it is held. */
  private fun reopenHeld(draftId: String, during: (org.gratisgis.field.ui.formcapture.FormCaptureViewModel) -> Unit): org.gratisgis.field.ui.formcapture.FormCaptureViewModel {
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    val reached = java.util.concurrent.atomic.AtomicBoolean(false)
    org.gratisgis.field.ui.formcapture.FormLoadHooks.beforeDraftRead = { reached.set(true); gate.await() }
    val vm = captureModel(draftId)
    flow.waitFor(what = "the load to reach the held point") { reached.get() }
    during(vm)
    Thread.sleep(700)
    gate.complete(Unit)
    flow.waitFor(what = "the form to finish loading") { !vm.state.value.busy }
    return vm
  }

  @Test
  fun aSaveAskedForWhileADraftIsBeingOpenedDoesNotOverwriteIt() {
    openMap(twoQuestionForm)
    val id = aSavedDraft()
    val vm = reopenHeld(id) { it.saveDraft() }
    assertTrue("the draft is still the saved one", storedDraft(id)?.contains("Stream A") == true)
    assertEquals("and the form has its answer", "Stream A", vm.state.value.snapshot.response["name"]?.jsonPrimitive?.content)
  }

  @Test
  fun anAnswerGivenWhileADraftIsBeingOpenedGoesInOnTopOfItAndIsNotLost() {
    openMap(twoQuestionForm)
    val id = aSavedDraft()
    val vm = reopenHeld(id) { it.setAnswer("note", kotlinx.serialization.json.JsonPrimitive("late"), "late") }
    flow.waitFor(what = "both answers to be stored") { storedDraft(id).let { it?.contains("Stream A") == true && it.contains("late") } }
    assertEquals("Stream A", vm.state.value.snapshot.response["name"]?.jsonPrimitive?.content)
    assertEquals("late", vm.state.value.snapshot.response["note"]?.jsonPrimitive?.content)
  }

  @Test
  fun aFormLeftWhileItsDraftIsBeingOpenedLeavesTheDraftAsItWas() {
    openMap(twoQuestionForm)
    val id = aSavedDraft()
    // Back pressed while the draft is still being read: leaving writes the draft on its way out, and the form has nothing in it yet.
    val left = java.util.concurrent.atomic.AtomicBoolean(false)
    reopenHeld(id) { it.leave { left.set(true) } }
    flow.waitFor(what = "the form to close") { left.get() }
    InstrumentationRegistry.getInstrumentation().runOnMainSync { modelStore.clear() }
    runBlocking { EditDrafts.settle() }
    Thread.sleep(1_000)
    assertTrue("the draft is still the saved one", storedDraft(id)?.contains("Stream A") == true)
  }

  private fun aPoint() = kotlinx.serialization.json.buildJsonObject {
    put("type", kotlinx.serialization.json.JsonPrimitive("Point"))
    put("coordinates", kotlinx.serialization.json.JsonArray(listOf(kotlinx.serialization.json.JsonPrimitive(-81.636), kotlinx.serialization.json.JsonPrimitive(38.359))))
  }

  private fun aDraftRow(id: String, answers: String, owner: String?): DraftEntity = DraftEntity(
    id = id,
    collectionId = ids.COLLECTION,
    formId = ids.FORM,
    layerKey = "points",
    dataLayerId = ids.DATA_LAYER,
    responseJson = answers,
    updatedAt = java.time.Instant.now().toString(),
    ownerUserId = owner,
    portal = scope.portal,
    geometryJson = aPoint().toString(),
  )

  private fun draftCount() = runBlocking(Dispatchers.IO) { app.db.drafts().forCollection(ids.COLLECTION) }.size

  @Test
  fun aDraftThatIsGoneIsNotOpenedAsAnEmptyNewRecord() {
    openMap(twoQuestionForm)
    val vm = captureModel("a-draft-that-is-not-there", resume = true)
    flow.waitFor(what = "the form to say it cannot open") { !vm.state.value.busy && vm.state.value.message != null }
    assertNull("no form is drawn", vm.state.value.model)
    assertTrue("it says the draft is gone: ${vm.state.value.message}", vm.state.value.message!!.contains("no longer on the phone"))
    Thread.sleep(700)
    assertNull("nothing is written under its id", storedDraft("a-draft-that-is-not-there"))
    assertEquals("and no other draft appears", 0, draftCount())
  }

  @Test
  fun anotherAccountsDraftIsNotOpenedAsAnEmptyNewRecordAndIsLeftAsItWas() {
    openMap(twoQuestionForm)
    val theirs = aDraftRow("foreign-draft", """{"name":"Theirs"}""", owner = "someone-else")
    runBlocking(Dispatchers.IO) { app.db.drafts().upsert(theirs) }
    val vm = captureModel("foreign-draft", resume = true)
    flow.waitFor(what = "the form to say it cannot open") { !vm.state.value.busy && vm.state.value.message != null }
    assertNull("no form is drawn", vm.state.value.model)
    assertTrue("it says whose it is: ${vm.state.value.message}", vm.state.value.message!!.contains("another account"))
    Thread.sleep(700)
    assertEquals("their draft is as it was", theirs.responseJson, storedDraft("foreign-draft"))
    assertEquals("and no other draft appears", 1, draftCount())
  }

  @Test
  fun aRowThatAppearsUnderANewFormsIdAfterItLookedIsKeptAndTheFormGoesOnUnderItsOwnId() {
    openMap(twoQuestionForm)
    val rival = aDraftRow("race-id", """{"name":"Stream A"}""", owner = FixtureTokens.SUBJECT)
    // The form looks for a draft under its id and finds none; a row is written there before the form's first write.
    org.gratisgis.field.ui.formcapture.FormLoadHooks.afterDraftRead = { app.db.drafts().upsert(rival) }
    val vm = captureModel("race-id")
    flow.waitFor(what = "the form to load") { !vm.state.value.busy && vm.state.value.model != null }
    assertEquals("the row that appeared is untouched", rival.responseJson, storedDraft("race-id"))
    assertTrue("the form goes on under an id of its own", vm.state.value.draftId != "race-id")
    vm.setAnswer("name", kotlinx.serialization.json.JsonPrimitive("Mine"), "Mine")
    flow.waitFor(what = "the form's own draft to be stored") { storedDraft(vm.state.value.draftId)?.contains("Mine") == true }
    assertEquals("the other row is still untouched after an answer", rival.responseJson, storedDraft("race-id"))
    assertEquals("both are kept", 2, draftCount())
  }

  @Test
  fun aFormOpenedRightAfterAnotherClosedOnTheSameDraftWaitsForItsWriteAndReadsIt() {
    openMap(twoQuestionForm)
    val id = aSavedDraft()
    val first = captureModel(id, resume = true)
    flow.waitFor(what = "the first form to load") { !first.state.value.busy && first.state.value.model != null }
    first.setAnswer("note", kotlinx.serialization.json.JsonPrimitive("typed last"), "typed last")
    flow.waitFor(what = "the note to be taken") { first.state.value.snapshot.response["note"]?.jsonPrimitive?.content == "typed last" }
    // Close it with its closing write held, and open the draft again at once.
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    val reached = java.util.concurrent.atomic.AtomicBoolean(false)
    org.gratisgis.field.ui.formcapture.FormLoadHooks.beforeTearDownWrite = { reached.set(true); gate.await() }
    InstrumentationRegistry.getInstrumentation().runOnMainSync { modelStore.clear() }
    flow.waitFor(what = "the closing write to be reached") { reached.get() }
    val second = captureModel(id, resume = true)
    Thread.sleep(1_500)
    assertTrue("the second form is still waiting for the first one's write", second.state.value.busy && second.state.value.model == null)
    gate.complete(Unit)
    flow.waitFor(what = "the second form to load") { !second.state.value.busy && second.state.value.model != null }
    assertEquals("Stream A", second.state.value.snapshot.response["name"]?.jsonPrimitive?.content)
    assertEquals("typed last", second.state.value.snapshot.response["note"]?.jsonPrimitive?.content)
    assertTrue("and Room holds both", storedDraft(id).let { it?.contains("Stream A") == true && it.contains("typed last") })
    assertEquals("one draft", 1, draftCount())
  }

  @Test
  fun aFormOpenedWhileTheClosingWriteIsStillHeldPastTheWaitDoesNotOpenAndWritesNothing() {
    openMap(twoQuestionForm)
    val id = aSavedDraft()
    val first = captureModel(id, resume = true)
    flow.waitFor(what = "the first form to load") { !first.state.value.busy && first.state.value.model != null }
    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    val reached = java.util.concurrent.atomic.AtomicBoolean(false)
    org.gratisgis.field.ui.formcapture.FormLoadHooks.beforeTearDownWrite = { reached.set(true); gate.await() }
    org.gratisgis.field.ui.formcapture.FormLoadHooks.settleTimeoutMs = 800L
    InstrumentationRegistry.getInstrumentation().runOnMainSync { modelStore.clear() }
    flow.waitFor(what = "the closing write to be reached") { reached.get() }
    val second = captureModel(id, resume = true)
    flow.waitFor(what = "the second form to say it cannot open yet") { !second.state.value.busy && second.state.value.message != null }
    assertNull("no form is drawn", second.state.value.model)
    assertTrue("it says the draft is still being saved: ${second.state.value.message}", second.state.value.message!!.contains("still being saved"))
    gate.complete(Unit)
    Thread.sleep(700)
    assertTrue("the draft is as it was", storedDraft(id)?.contains("Stream A") == true)
    assertEquals("one draft", 1, draftCount())
  }

  @Test
  fun aFormWithNoPlaceThatMeetsARowUnderItsIdGoesOnUnderANewIdAndItsPhotoRecordFollows() {
    openMap(twoQuestionForm)
    val rival = aDraftRow("race-two", """{"name":"Stream A"}""", owner = FixtureTokens.SUBJECT)
    org.gratisgis.field.ui.formcapture.FormLoadHooks.afterDraftRead = { app.db.drafts().upsert(rival) }
    val vm = captureModel("race-two", withPlace = false)
    flow.waitFor(what = "the form to load") { !vm.state.value.busy && vm.state.value.model != null }
    vm.setAnswer("name", kotlinx.serialization.json.JsonPrimitive("Mine"), "Mine")
    flow.waitFor(what = "the form to go on under its own id") { vm.state.value.draftId != "race-two" && storedDraft(vm.state.value.draftId)?.contains("Mine") == true }
    assertEquals("the other row is untouched", rival.responseJson, storedDraft("race-two"))
    val newKey = org.gratisgis.field.feature.camera.PhotoTarget.recordKey(ids.COLLECTION, ids.DATA_LAYER, "points", vm.state.value.draftId)
    val oldKey = org.gratisgis.field.feature.camera.PhotoTarget.recordKey(ids.COLLECTION, ids.DATA_LAYER, "points", "race-two")
    assertNotNull("the photo record follows the new id", app.photoResults.openGeneration(newKey))
    assertNull("and the old id's record is closed", app.photoResults.openGeneration(oldKey))
  }

  @Test
  fun aFormThatHoldsAPhotoDoesNotGoOnUnderANewIdItWritesNothingAndTheCloseAsks() {
    openMap(twoQuestionForm)
    val rival = aDraftRow("race-three", """{"name":"Stream A"}""", owner = FixtureTokens.SUBJECT)
    org.gratisgis.field.ui.formcapture.FormLoadHooks.afterDraftRead = { app.db.drafts().upsert(rival) }
    val vm = captureModel("race-three", withPlace = false)
    flow.waitFor(what = "the form to load") { !vm.state.value.busy && vm.state.value.model != null }
    // A photo held for this record under its id (the id the other row now has).
    runBlocking(Dispatchers.IO) {
      val blob = java.util.UUID.randomUUID().toString()
      val file = app.blobStore.newFile(scope, blob).also { it.writeBytes(ByteArray(64)) }
      app.blobStore.insert(
        org.gratisgis.field.core.database.BlobEntity(
          id = blob, collectionId = ids.COLLECTION, dataLayerId = ids.DATA_LAYER, layerKey = "points", globalId = "race-three",
          fieldKey = null, fileName = "held.jpg", mimeType = "image/jpeg", sizeBytes = file.length(), filePath = file.absolutePath,
          capturedAt = "2026-12-05T10:00:00Z", ownerUserId = FixtureTokens.SUBJECT, portal = scope.portal,
          state = BlobStates.HELD, retryCount = 0, lastAttemptAt = null, storageKey = null, storageUrl = null, failureJson = null, storedAt = null,
        ),
      )
    }
    vm.setAnswer("name", kotlinx.serialization.json.JsonPrimitive("Mine"), "Mine")
    // Closing asks instead of closing: the save failed, so what was typed is not dropped.
    vm.leave { }
    flow.waitFor(what = "the close to ask") { vm.state.value.leaveFailed }
    assertEquals("the form kept its id", "race-three", vm.state.value.draftId)
    assertEquals("the other row is untouched", rival.responseJson, storedDraft("race-three"))
    assertEquals("and nothing else was written", 1, draftCount())
  }

  /** A form-first VM that has hit the held-photo conflict on [id]: the other draft's row and a photo are under that id. */
  private fun inTheConflictState(id: String): Pair<org.gratisgis.field.ui.formcapture.FormCaptureViewModel, DraftEntity> {
    val rival = aDraftRow(id, """{"name":"Stream A"}""", owner = FixtureTokens.SUBJECT)
    org.gratisgis.field.ui.formcapture.FormLoadHooks.afterDraftRead = { app.db.drafts().upsert(rival) }
    val vm = captureModel(id, withPlace = false)
    flow.waitFor(what = "the form to load") { !vm.state.value.busy && vm.state.value.model != null }
    runBlocking(Dispatchers.IO) {
      val blob = java.util.UUID.randomUUID().toString()
      val file = app.blobStore.newFile(scope, blob).also { it.writeBytes(ByteArray(64)) }
      app.blobStore.insert(
        org.gratisgis.field.core.database.BlobEntity(
          id = blob, collectionId = ids.COLLECTION, dataLayerId = ids.DATA_LAYER, layerKey = "points", globalId = id,
          fieldKey = null, fileName = "held.jpg", mimeType = "image/jpeg", sizeBytes = file.length(), filePath = file.absolutePath,
          capturedAt = "2026-12-05T10:00:00Z", ownerUserId = FixtureTokens.SUBJECT, portal = scope.portal,
          state = BlobStates.HELD, retryCount = 0, lastAttemptAt = null, storageKey = null, storageUrl = null, failureJson = null, storedAt = null,
        ),
      )
    }
    vm.setAnswer("name", kotlinx.serialization.json.JsonPrimitive("Mine"), "Mine")
    vm.leave { }
    flow.waitFor(what = "the close to ask") { vm.state.value.leaveFailed }
    return vm to rival
  }

  private fun heldPhotosUnder(id: String): Int = runBlocking(Dispatchers.IO) {
    app.db.blobs().forFeature(ids.COLLECTION, ids.DATA_LAYER, "points", id).size
  }

  @Test
  fun discardingAFormInTheConflictStateLeavesTheOtherDraftAndItsPhotosAlone() {
    openMap(twoQuestionForm)
    val (vm, rival) = inTheConflictState("race-four")
    val done = java.util.concurrent.atomic.AtomicBoolean(false)
    vm.discard { done.set(true) }
    flow.waitFor(what = "the form to close") { done.get() }
    assertEquals("the other draft is still there", rival.responseJson, storedDraft("race-four"))
    assertEquals("and so is its photo", 1, heldPhotosUnder("race-four"))
  }

  @Test
  fun submittingAFormInTheConflictStateIsRefusedAndTouchesNothing() {
    openMap(twoQuestionForm)
    val (vm, rival) = inTheConflictState("race-five")
    val refused = java.util.concurrent.atomic.AtomicReference<String?>(null)
    vm.submit(onDone = { }, onRefused = { _, m -> refused.set(m) })
    flow.waitFor(what = "the submit to be refused") { refused.get() != null }
    assertTrue("it says why: ${refused.get()}", refused.get()!!.contains("could not save"))
    assertEquals("the other draft is still there", rival.responseJson, storedDraft("race-five"))
    assertEquals("and so is its photo", 1, heldPhotosUnder("race-five"))
  }

  @Test
  fun anEditLeftWhileItIsStillLoadingKeepsTheKeptEditAndItsHeldPhoto() {
    openMap(FieldFlow.NO_PHOTO_FORM)
    val ref = FeatureRef(ids.COLLECTION, ids.DATA_LAYER, "points", "feat-point-1")
    val key = EditDrafts.key(scope, ref)
    val held = heldAttachment()
    EditDrafts.keep(
      app.db, key,
      EditDrafts.Draft("""{"answers":{"name":"Kept edit"},"photos":{},"attachments":["$held"]}""", null, kotlinx.serialization.json.JsonObject(emptyMap())),
    )
    runBlocking { EditDrafts.settle() }
    assertNotNull("the kept edit is stored", runBlocking(Dispatchers.IO) { app.db.forms().get(key) })

    val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
    val reached = java.util.concurrent.atomic.AtomicBoolean(false)
    org.gratisgis.field.ui.formcapture.FormLoadHooks.beforeEditOpen = { reached.set(true); gate.await() }
    lateinit var vm: org.gratisgis.field.ui.details.FeatureEditViewModel
    InstrumentationRegistry.getInstrumentation().runOnMainSync {
      val factory = object : androidx.lifecycle.ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : androidx.lifecycle.ViewModel> create(modelClass: Class<T>): T =
          org.gratisgis.field.ui.details.FeatureEditViewModel(app, ref, null) as T
      }
      vm = androidx.lifecycle.ViewModelProvider(modelStore, factory)[org.gratisgis.field.ui.details.FeatureEditViewModel::class.java]
    }
    flow.waitFor(what = "the edit load to reach the held point") { reached.get() }
    // Back, while the edit is still loading: nothing is changed, so it leaves at once.
    val left = java.util.concurrent.atomic.AtomicBoolean(false)
    vm.leave { left.set(true) }
    flow.waitFor(what = "the edit to close") { left.get() }
    gate.complete(Unit)
    runBlocking { EditDrafts.settle() }

    assertNotNull("the kept edit is still there", runBlocking(Dispatchers.IO) { app.db.forms().get(key) })
    assertEquals("and the photo it names is still held", BlobStates.HELD, runBlocking(Dispatchers.IO) { app.db.blobs().get(held) }?.state)
  }

  @Test
  fun aDraftThatCannotBeOpenedIsLeftAsItIsAndTheFormSaysSo() {
    openMap(twoQuestionForm)
    val id = aSavedDraft()
    org.gratisgis.field.ui.formcapture.FormLoadHooks.beforeDraftRead = { error("the draft could not be read") }
    val vm = captureModel(id)
    flow.waitFor(what = "the load to end") { !vm.state.value.busy }
    assertNull("no form is shown over a draft that did not open", vm.state.value.model)
    assertNotNull("the person is told", vm.state.value.message)
    vm.saveDraft()
    Thread.sleep(700)
    assertTrue("the draft is untouched", storedDraft(id)?.contains("Stream A") == true)
  }

  private val repeatingVoiceForm = """
    {"schemaVersion":1,"id":"${FixturePortal.Ids.FORM}","title":"Visits survey",
     "questions":[{"id":"visits","type":"group","label":"Visits","repeat":{"min":0},
       "children":[{"id":"note","type":"text","label":"Note"},{"id":"memo","type":"audio","label":"Memo"}]}]}
  """.trimIndent()

  private fun visitCount(vm: org.gratisgis.field.ui.formcapture.FormCaptureViewModel) =
    (vm.state.value.snapshot.response["visits"] as? kotlinx.serialization.json.JsonArray)?.size ?: 0

  @Test
  fun aRecordingStartedInAnEntryOfARealFormFindsItsEntryAfterTheFormIsTornDown() {
    openMap(repeatingVoiceForm)
    val layer = runBlocking(Dispatchers.IO) { app.db.layers().get(ids.COLLECTION, ids.DATA_LAYER, "points") }!!
    val point = kotlinx.serialization.json.buildJsonObject {
      put("type", kotlinx.serialization.json.JsonPrimitive("Point"))
      put("coordinates", kotlinx.serialization.json.JsonArray(listOf(kotlinx.serialization.json.JsonPrimitive(-81.636), kotlinx.serialization.json.JsonPrimitive(38.359))))
    }
    lateinit var vm: org.gratisgis.field.ui.formcapture.FormCaptureViewModel
    InstrumentationRegistry.getInstrumentation().runOnMainSync {
      val factory = object : androidx.lifecycle.ViewModelProvider.Factory {
        @Suppress("UNCHECKED_CAST")
        override fun <T : androidx.lifecycle.ViewModel> create(modelClass: Class<T>): T =
          org.gratisgis.field.ui.formcapture.FormCaptureViewModel(app, ids.COLLECTION, layer.boundFormItemId, layer, null, point) as T
      }
      vm = androidx.lifecycle.ViewModelProvider(modelStore, factory)[org.gratisgis.field.ui.formcapture.FormCaptureViewModel::class.java]
    }
    flow.waitFor(what = "the form to load") { !vm.state.value.busy && vm.state.value.model != null }
    vm.addEntry("visits")
    flow.waitFor(what = "the first entry") { visitCount(vm) == 1 }
    vm.addEntry("visits")
    flow.waitFor(what = "the second entry") { visitCount(vm) == 2 }
    // The recording starts in the second entry.
    val target = vm.photoTarget("visits[1].memo")
    assertTrue("the target names the entry by its id", target.entryKeys.containsKey("visits"))
    assertNotNull("and the family of the form's ids", target.entryLineage)
    // The first entry is removed while the recording runs: the entry it began in is now the first.
    vm.removeEntry("visits", 0)
    flow.waitFor(what = "the first entry to be removed") { visitCount(vm) == 1 }
    val draftId = vm.state.value.draftId
    flow.waitFor(what = "the draft with the entry ids to be stored") {
      runBlocking(Dispatchers.IO) { app.db.drafts().get(draftId) }?.responseJson?.contains("_entryIds") == true
    }

    // The recorder had started its shot (that is how the form knows a clip is coming) when the screen is torn down.
    val shot = app.photoResults.shotStarted(target.recordKey)
    InstrumentationRegistry.getInstrumentation().runOnMainSync { modelStore.clear() }
    val clip = runBlocking(Dispatchers.IO) {
      org.gratisgis.field.feature.camera.MediaSaver(app.blobStore).saveBytes(target, scope, byteArrayOf(1, 2, 3), "m4a", "audio/mp4", "clip.m4a")
    }
    // The clip arrives the way a finished recording does: into the closing form's hand-over or the stored draft.
    val delivered = runBlocking(Dispatchers.IO) {
      org.gratisgis.field.feature.camera.AudioDelivery.deliver(app.photoResults, shot, target, clip.id, late = org.gratisgis.field.ui.formcapture.LateClips(app))
    }
    app.photoResults.shotEnded(target.recordKey, shot)
    assertTrue("the clip is taken, not thrown away", delivered)
    flow.waitFor(timeoutMs = 60_000, what = "the clip to be in the stored draft") {
      runBlocking(Dispatchers.IO) { app.db.drafts().get(draftId) }?.responseJson?.contains(clip.id) == true
    }

    val stored = checkNotNull(runBlocking(Dispatchers.IO) { app.db.drafts().get(draftId) })
    val visits = Json.parseToJsonElement(stored.responseJson).jsonObject["visits"]!!.jsonArray
    assertEquals("one entry is left", 1, visits.size)
    assertEquals(
      "the clip is in the entry it began in, now the first", listOf(clip.id),
      visits[0].jsonObject["memo"]!!.jsonArray.map { it.jsonPrimitive.content },
    )
    assertNotNull("and the file is still held", runBlocking(Dispatchers.IO) { app.db.blobs().get(clip.id) })
  }

  @Test
  fun anEditRestoredAfterAKillNeverTakesOverAKeptEditThatCannotBeRead() {
    openMap(FieldFlow.NO_PHOTO_FORM)
    val ref = FeatureRef(ids.COLLECTION, ids.DATA_LAYER, "points", "feat-point-1")
    val key = EditDrafts.key(scope, ref)
    val held = heldAttachment()
    val broken = "not an edit, but it names $held"
    runBlocking(Dispatchers.IO) { app.db.forms().upsert(org.gratisgis.field.core.database.FormEntity(key, broken, null, "t")) }
    val saved = """{"answers":{"name":"Typed before the kill"},"photos":{},"attachments":["$held"]}"""

    val vm = openEditModel(saved)
    vm.setAnswer("name", kotlinx.serialization.json.JsonPrimitive("Typed again"), "Typed again")
    flow.waitFor(what = "the answer to be taken") { vm.state.value.snapshot.response["name"]?.jsonPrimitive?.content == "Typed again" }
    runBlocking { EditDrafts.settle() }

    assertEquals("the unreadable row is not overwritten", broken, runBlocking(Dispatchers.IO) { app.db.forms().get(key) }?.schemaJson)
    assertEquals("and the photo it names is still held", BlobStates.HELD, runBlocking(Dispatchers.IO) { app.db.blobs().get(held) }?.state)
  }

  @Test
  fun anEditOpenedFreshDropsAPhotoLeftByAnEditThatWasNeverSaved() {
    openMap(FieldFlow.NO_PHOTO_FORM)
    val held = heldAttachment()

    val vm = openEditModel(null)

    assertTrue(!vm.isDirty())
    assertNull(runBlocking(Dispatchers.IO) { app.db.blobs().get(held) })
  }

  @Test
  fun leavingAnEditWithoutSavingDropsTheRecordPhotosTakenInIt() {
    openMap(FieldFlow.NO_PHOTO_FORM)
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.takePhoto("_attachments")
    assertEquals(1, runBlocking(Dispatchers.IO) { app.db.blobs().all() }.size)
    flow.tap("form.back")
    // A touched form asks before it throws the work away.
    flow.waitForTag("edit.discard.dialog")
    flow.tap("edit.discard.confirm")
    flow.waitFor(what = "the photo dropped") { runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty() }
  }

  @Test
  fun backFromATouchedEditAsksAndKeepEditingKeepsTheWork() {
    openMap(FieldFlow.NO_PHOTO_FORM)
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.takePhoto("_attachments")
    flow.tap("form.back")
    flow.waitForTag("edit.discard.dialog")
    flow.tap("edit.discard.cancel")
    flow.waitForTag("feature.edit.form")
    assertEquals("the photo is still there", 1, runBlocking(Dispatchers.IO) { app.db.blobs().all() }.size)
  }

  @Test
  fun backFromAnUntouchedEditLeavesWithoutAsking() {
    openMap(FieldFlow.NO_PHOTO_FORM)
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.tap("form.back")
    flow.waitForTag("feature.details")
    assertTrue(compose.onAllNodesWithTag("edit.discard.dialog").fetchSemanticsNodes().isEmpty())
  }

  @Test
  fun clearingAValueQueuesAnUpdateThatBlanksItAndTheDrainSendsTheNull() {
    openMap(FieldFlow.NO_PHOTO_FORM)
    tapFirstPoint()
    editName("")
    flow.waitFor(what = "the queued update") { queue().any { it.op == "update" } }
    val row = queue().single { it.op == "update" }
    val props = Json.parseToJsonElement(row.propertiesJson!!).jsonObject
    assertTrue("name is sent as an explicit null", props["name"] is kotlinx.serialization.json.JsonNull)
    app.connectivity.setOverride(null)
    assertEquals(1, drain().synced)
    assertTrue(portal.requests.last { it.method == "PATCH" }.body!!.contains("\"name\":null"))
  }

  @Test
  fun reApplyingAConflictedUpdateSendsItsPhotoToo() {
    openMap(FieldFlow.PHOTO_FORM)
    tapFirstPoint()
    flow.tap("feature.edit")
    flow.waitForTag("feature.edit.form")
    flow.takePhoto()
    compose.onNodeWithTag("form.submit").performClick()
    flow.waitFor(what = "the queued update") { queue().any { it.op == "update" } }
    val live = """{"type":"Feature","geometry":{"type":"Point","coordinates":[-81.635,38.358]},"properties":{"_global_id":"feat-point-1","_observation_id":"obs-theirs","name":"Theirs"}}"""
    portal.conflictNext("feat-point-1", live)
    portal.setLiveFeature("feat-point-1", live)
    app.connectivity.setOverride(null)
    drain()
    val parked = queue().single { it.op == "update" }
    assertEquals("rejected", parked.syncStatus)

    val outcome = runBlocking(Dispatchers.IO) {
      PortalClient("${portal.baseUrl}/api", app.auth, portal.engine()).use { client ->
        val reapplier = org.gratisgis.field.feature.sync.ConflictReapplier(app.db, client, app.engine.await(), app.blobStore, scope) { it == scope }
        reapplier.apply(parked, reapplier.plan(parked))
      }
    }
    assertEquals(org.gratisgis.field.feature.sync.ReapplyOutcome.Cleared, outcome)
    val patch = portal.requests.last { it.method == "PATCH" }
    assertTrue("the re-apply carries the photo's descriptor", patch.body!!.contains("fixture/"))
    assertTrue(queue().isEmpty())
    assertTrue(runBlocking(Dispatchers.IO) { app.db.blobs().all() }.isEmpty())
  }
}
