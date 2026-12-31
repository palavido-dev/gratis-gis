// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.Manifest
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.testing.FixtureTokens
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.auth.PendingSignIn
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapTestHooks
import androidx.compose.ui.test.performClick
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * What happens to features left as drafts while the crew keeps working:
 * their photos stay theirs, the collection page always shows what is on
 * the device now, and throwing something away, or signing out, is asked.
 */
@RunWith(AndroidJUnit4::class)
class DraftLifecycleTest {

  @get:Rule
  val compose = fieldEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val flow by lazy { FieldFlow(compose) }
  private val app get() = flow.app
  private val collectionId get() = flow.ids.COLLECTION

  @Before
  fun grantCamera() {
    InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(app.packageName, Manifest.permission.CAMERA)
  }

  @After
  fun tearDown() {
    scenario?.close()
    app.useLocationSource(null)
    flow.goOnline()
  }

  private fun drafts() = runBlocking(Dispatchers.IO) { app.db.drafts().forCollection(collectionId) }

  /** The one draft there should be; when there are more, the message says what each one is. */
  private fun theDraft(): org.gratisgis.field.core.database.DraftEntity {
    val all = drafts()
    assertEquals(
      "one draft expected, found: " + all.joinToString { "[id=${it.id} collection=${it.collectionId} geometry=${it.geometryJson} updatedAt=${it.updatedAt} answers=${it.responseJson}]" },
      1,
      all.size,
    )
    return all.single()
  }
  private fun blobs() = runBlocking(Dispatchers.IO) { app.db.blobs().all() }
  private fun queued() = runBlocking(Dispatchers.IO) { app.db.queue().forCollection(collectionId) }

  /** Signed in, the collection on the device with the photo form, the map open, offline. */
  private fun openMapWithPhotoForm(form: String = FieldFlow.PHOTO_FORM): org.gratisgis.field.feature.auth.InMemoryTokenStore {
    val store = FixtureSession.install(signedIn = true)
    flow.useManualLocation()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    flow.bindForm(form)
    flow.goOffline()
    flow.openOnMap()
    return store
  }

  private fun leaveForm() {
    flow.tap("form.back")
    flow.waitFor(what = "the form to close") { !flow.hasTag("capture.form") }
  }

  private fun db() = app.db.openHelper.writableDatabase

  @Test
  fun saveDraftKeepsTheDraftAndClosesTheForm() {
    openMapWithPhotoForm()
    flow.placePointAtCrosshair()
    flow.waitFor(what = "the draft with the placed place") { drafts().singleOrNull()?.geometryJson != null }
    flow.tap("form.save_draft")
    flow.waitFor(what = "Save draft to close the form") { !flow.hasTag("capture.form") }
    assertEquals(1, drafts().size)
  }

  @Test
  fun aFailedSaveDraftKeepsTheFormOpenAndAsks() {
    openMapWithPhotoForm()
    flow.placePointAtCrosshair()
    flow.waitFor(what = "the draft with the placed place") { drafts().singleOrNull()?.geometryJson != null }
    db().execSQL("CREATE TRIGGER no_draft_writes BEFORE UPDATE ON draft BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    try {
      flow.tap("form.save_draft")
      flow.waitForTag("draft.failed.dialog")
      assertTrue("the form stays open", flow.hasTag("capture.form"))
      flow.tap("draft.stay")
    } finally {
      db().execSQL("DROP TRIGGER IF EXISTS no_draft_writes")
    }
  }

  @Test
  fun aFailedDraftWriteKeepsTheFormOpenAndAsksInsteadOfClosingSilently() {
    openMapWithPhotoForm()
    flow.placePointAtCrosshair()
    flow.waitFor(what = "the draft with the placed place") { drafts().singleOrNull()?.geometryJson != null }
    // The phone cannot write the draft now (a full or failing disk behaves the same way).
    db().execSQL("CREATE TRIGGER no_draft_writes BEFORE UPDATE ON draft BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    try {
      flow.tap("form.back")
      flow.waitForTag("draft.failed.dialog")
      assertTrue("the form stays open", flow.hasTag("capture.form"))

      // Try again fails again and asks again.
      flow.tap("draft.retry")
      flow.waitForTag("draft.failed.dialog")

      // Stay: the form is still there, nothing was thrown away.
      flow.tap("draft.stay")
      flow.waitFor(what = "the dialog to go") { !flow.hasTag("draft.failed.dialog") }
      assertTrue(flow.hasTag("capture.form"))
      assertEquals(1, drafts().size)

      // Leave without saving closes at once; the dialog's message already carries the warning.
      flow.tap("form.back")
      flow.waitForTag("draft.failed.dialog")
      flow.tap("draft.leave")
      flow.waitFor(what = "the form to close") { !flow.hasTag("capture.form") }
    } finally {
      db().execSQL("DROP TRIGGER IF EXISTS no_draft_writes")
    }
  }

  @Test
  fun aSessionThatEndsUnderAFormKeepsTheDraftAndItsPhotoForTheSamePersonSigningInAgain() {
    val store = openMapWithPhotoForm()
    flow.placePointAtCrosshair()
    flow.takePhoto()
    val photoId = blobs().single().id
    val owner = FixtureTokens.tokenSet(FixtureSession.portal.issuer).subject

    // The sign-in server refuses the session: the phone forgets its tokens. The open form stays up.
    app.auth.signOut(endAtServer = false)
    assertFalse(app.auth.isSignedIn)
    assertTrue("the form is not taken away", flow.hasTag("capture.form"))
    leaveForm()
    assertTrue(theDraft().responseJson.contains(photoId))
    assertEquals(owner, theDraft().ownerUserId)
    assertEquals(BlobStates.HELD, blobs().single { it.id == photoId }.state)

    // The same person signs in again (the browser's redirect), and the draft is offered with its photo.
    // The sign-in needs the portal: the fixture is online again.
    flow.goOnline()
    store.savePending(PendingSignIn(verifier = FixtureSession.PENDING_VERIFIER, state = FixtureSession.PENDING_STATE, issuer = FixtureSession.portal.issuer))
    val redirect = android.net.Uri.parse("gratisgis://auth-callback?code=fixture-code&state=${FixtureSession.PENDING_STATE}")
    scenario!!.onActivity { activity ->
      activity.startActivity(
        android.content.Intent.makeMainActivity(android.content.ComponentName(activity, MainActivity::class.java)).setData(redirect),
      )
    }
    flow.waitFor(what = "the person to be signed in again") { app.auth.isSignedIn }
    flow.reopenCollectionPage()
    flow.openDraft("the draft's form") { flow.hasTag("form.photo.photo.$photoId") }
    flow.waitForTag("form.photo.photo.$photoId")
    leaveForm()
    assertNotNull(blobs().firstOrNull { it.id == photoId })
  }

  @Test
  fun aDifferentPersonSigningInAfterTheSessionEndedIsNotOfferedTheFirstPersonsDraftOrPhoto() {
    val store = openMapWithPhotoForm()
    flow.placePointAtCrosshair()
    flow.takePhoto()
    val photoId = blobs().single().id
    app.auth.signOut(endAtServer = false)
    leaveForm()
    val draft = theDraft()
    assertEquals(FixtureTokens.SUBJECT, draft.ownerUserId)

    // Somebody else signs in at the banner (the browser's redirect).
    FixtureSession.portal.tokenSubject = "fixture-user-2"
    flow.goOnline()
    store.savePending(PendingSignIn(verifier = FixtureSession.PENDING_VERIFIER, state = FixtureSession.PENDING_STATE, issuer = FixtureSession.portal.issuer))
    val redirect = android.net.Uri.parse("gratisgis://auth-callback?code=fixture-code&state=${FixtureSession.PENDING_STATE}")
    scenario!!.onActivity { activity ->
      activity.startActivity(
        android.content.Intent.makeMainActivity(android.content.ComponentName(activity, MainActivity::class.java)).setData(redirect),
      )
    }
    flow.waitFor(what = "the other person to be signed in") { app.auth.tokens.value?.subject == "fixture-user-2" }
    val now = app.accountScope()
    assertNotNull(now)
    assertFalse("the first person's draft is not the new person's", now!!.ownsDraft(theDraft()))
    // Their draft and photo stay theirs, held, for when they sign in again.
    assertEquals(FixtureTokens.SUBJECT, theDraft().ownerUserId)
    assertEquals(BlobStates.HELD, blobs().single { it.id == photoId }.state)
    assertFalse("the photo is not the new person's", now.ownsBlob(blobs().single { it.id == photoId }))
  }

  @Test
  fun aDraftWriteThatWorksAgainLetsTheFormCloseWithItsDraft() {
    openMapWithPhotoForm()
    flow.placePointAtCrosshair()
    flow.waitFor(what = "the draft with the placed place") { drafts().singleOrNull()?.geometryJson != null }
    db().execSQL("CREATE TRIGGER no_draft_writes BEFORE UPDATE ON draft BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    try {
      flow.tap("form.back")
      flow.waitForTag("draft.failed.dialog")
      db().execSQL("DROP TRIGGER IF EXISTS no_draft_writes")
      flow.tap("draft.retry")
      flow.waitFor(what = "the form to close") { !flow.hasTag("capture.form") }
      assertEquals(1, drafts().size)
    } finally {
      db().execSQL("DROP TRIGGER IF EXISTS no_draft_writes")
    }
  }

  @Test
  fun aPlacedFeatureIsADraftAsSoonAsItsFormOpensWithNoAnswerYet() {
    openMapWithPhotoForm()
    flow.placePointAtCrosshair()
    flow.waitFor(what = "the draft with the placed place") { drafts().singleOrNull()?.geometryJson != null }
    val draft = drafts().single()
    assertTrue(draft.geometryJson!!.contains("Point"))
  }

  @Test
  fun aLeftDraftKeepsItsOwnPhotoWhileAnotherFeatureIsCollected() {
    openMapWithPhotoForm()

    // Feature A, with a photo, left as a draft.
    flow.placePointAtCrosshair()
    flow.takePhoto()
    val photoA = blobs().single().id
    leaveForm()
    assertTrue(theDraft().responseJson.contains(photoA))

    // Feature B, with its own photo, submitted.
    flow.placePointAtCrosshair()
    flow.takePhoto()
    flow.tap("form.submit")
    flow.waitFor(what = "B queued") { queued().size == 1 }
    flow.waitFor(what = "the form to close") { !flow.hasTag("capture.form") }

    // B's own draft goes with its submit; only A's is left.
    flow.waitFor(what = "only A's draft left") { drafts().size == 1 }
    // A still has exactly its photo, in the draft and on the device.
    val draftA = theDraft()
    assertTrue("A keeps its photo", draftA.responseJson.contains(photoA))
    val others = blobs().map { it.id }.filter { it != photoA }
    assertTrue("B's photo is not in A", others.none { draftA.responseJson.contains(it) })
    assertEquals(BlobStates.HELD, blobs().single { it.id == photoA }.state)

    // Resuming A shows its photo, and leaving it again changes nothing.
    flow.reopenCollectionPage()
    flow.openDraft("the draft's form") { flow.hasTag("form.photo.photo.$photoA") }
    flow.waitForTag("form.photo.photo.$photoA")
    Screenshots.captureScreen("draft-resumed-with-photo")
    leaveForm()
    assertTrue(theDraft().responseJson.contains(photoA))
    assertNotNull(blobs().firstOrNull { it.id == photoA })
  }

  @Test
  fun aLeftDraftKeepsAPhotoTakenForTheRecordItselfAndResumeShowsIt() {
    // A form with a photo question takes photos there, so the record's own Photos section is only on a form without one.
    openMapWithPhotoForm(FieldFlow.NO_PHOTO_FORM)
    flow.placePointAtCrosshair()
    flow.waitForTag("form.photo.add._attachments")
    compose.onNodeWithTag("form.photo.add._attachments").performScrollTo().performClick()
    flow.waitForTag("screen.camera")
    flow.waitFor(what = "shutter enabled") { flow.hasTag("camera.shutter") }
    flow.tap("camera.shutter")
    flow.waitForTag("camera.thumb.0")
    val row = blobs().single()
    assertNull("a record photo belongs to no question", row.fieldKey)
    flow.tap("camera.done")
    flow.waitForTag("form.photo._attachments.${row.id}")
    leaveForm()
    assertEquals(BlobStates.HELD, blobs().single { it.id == row.id }.state)
    assertEquals(1, drafts().size)

    flow.reopenCollectionPage()
    flow.openDraft("the draft's form") { flow.hasTag("form.photo._attachments.${row.id}") }
    flow.waitForTag("form.photo._attachments.${row.id}")
    leaveForm()
    assertNotNull(blobs().firstOrNull { it.id == row.id })
  }

  @Test
  fun theMapComesBackToWhereItWasAfterTheCameraForTheRecordsPhoto() {
    // A form with a photo question takes photos there, so the record's own Photos section is only on a form without one.
    openMapWithPhotoForm(FieldFlow.NO_PHOTO_FORM)
    flow.waitFor(what = "the map centre") { MapTestHooks.controller?.cameraCenter?.value != null }
    flow.placePointAtCrosshair()
    // Zoom in well past the framing, as a collector standing at the spot does, and let the camera settle.
    val spot = checkNotNull(MapTestHooks.controller!!.cameraCenter.value)
    MapTestHooks.controller!!.centerOn(LatLon(spot.lat + 0.0003, spot.lon + 0.0003), 19.0)
    flow.waitFor(what = "the camera to settle") {
      val c = MapTestHooks.controller!!.cameraCenter.value
      c != null && Math.abs(c.lat - (spot.lat + 0.0003)) < 1e-5 && Math.abs(MapTestHooks.controller!!.zoom.value - 19.0) < 0.05
    }
    val before = checkNotNull(MapTestHooks.controller!!.cameraCenter.value)
    val zoomBefore = MapTestHooks.controller!!.zoom.value

    compose.onNodeWithTag("form.photo.add._attachments").performScrollTo().performClick()
    flow.waitForTag("screen.camera")
    flow.waitFor(what = "shutter enabled") { flow.hasTag("camera.shutter") }
    flow.tap("camera.shutter")
    flow.waitForTag("camera.thumb.0")
    flow.tap("camera.done")
    flow.waitForTag("form.submit")

    // Back on the map: the same place and zoom, not the whole collection.
    flow.waitFor(what = "the camera back where it was") {
      val c = MapTestHooks.controller?.cameraCenter?.value
      c != null && Math.abs(c.lat - before.lat) < 1e-5 && Math.abs(c.lon - before.lon) < 1e-5 &&
        Math.abs(MapTestHooks.controller!!.zoom.value - zoomBefore) < 0.05
    }
  }

  @Test
  fun aResumedDraftBringsTheMapToItsPoint() {
    openMapWithPhotoForm()
    flow.waitFor(what = "the map centre") { MapTestHooks.controller?.cameraCenter?.value != null }
    flow.placePointAtCrosshair()
    val placed = checkNotNull(MapTestHooks.controller!!.cameraCenter.value)
    leaveForm()
    // Pan the map well away, as a person would between leaving and resuming.
    MapTestHooks.controller!!.centerOn(LatLon(placed.lat + 0.5, placed.lon + 0.5))
    flow.waitFor(what = "the map to move away") {
      val c = MapTestHooks.controller!!.cameraCenter.value
      c != null && Math.abs(c.lat - placed.lat) > 0.1
    }
    flow.reopenCollectionPage()
    flow.openDraft("the draft's form") { flow.hasTag("capture.form") }
    flow.waitForTag("capture.form")
    flow.waitFor(what = "the map to come back to the draft's point") {
      val c = MapTestHooks.controller!!.cameraCenter.value
      c != null && Math.abs(c.lat - placed.lat) < 1e-4 && Math.abs(c.lon - placed.lon) < 1e-4
    }
    Screenshots.captureScreen("1f-draft-resumed")
  }

  @Test
  fun aDiscardedDraftStaysGoneWhenAnotherFormIsOpened() {
    openMapWithPhotoForm()
    flow.placePointAtCrosshair()
    flow.takePhoto()
    val photoA = blobs().single().id
    leaveForm()

    // The page lists it (the page was opened before the draft existed); discarding asks first.
    flow.reopenCollectionPage()
    flow.waitForTag("collection.draft")
    flow.tap("collection.draft.discard")
    flow.waitForTag("discard.dialog")
    Screenshots.captureScreen("discard-draft-confirm")
    flow.tap("discard.cancel")
    flow.waitFor(what = "the dialog to close") { !flow.hasTag("discard.dialog") }
    assertEquals(1, drafts().size)
    flow.tap("collection.draft.discard")
    flow.tap("discard.confirm")
    flow.waitFor(what = "the draft to go") { drafts().isEmpty() }
    assertTrue("its photo goes with it", blobs().none { it.id == photoA })
    flow.waitFor(what = "the row to go") { !flow.hasTag("collection.draft") }

    // Another feature with a photo, left as a draft: the first stays gone.
    flow.tap("nav.back")
    flow.openMapFromList()
    flow.waitForTag("capture.add")
    flow.placePointAtCrosshair()
    flow.takePhoto()
    leaveForm()
    assertEquals(1, drafts().size)
    assertFalse(drafts().single().responseJson.contains(photoA))
  }

  @Test
  fun discardingFromTheFormAsksFirstAndRemovesTheFeature() {
    openMapWithPhotoForm()
    flow.placePointAtCrosshair()
    flow.takePhoto()
    flow.tap("form.discard")
    flow.waitForTag("discard.dialog")
    flow.tap("discard.cancel")
    flow.waitFor(what = "the dialog to close") { !flow.hasTag("discard.dialog") }
    assertTrue(flow.hasTag("capture.form"))
    flow.tap("form.discard")
    flow.tap("discard.confirm")
    flow.waitFor(what = "the form to close") { !flow.hasTag("capture.form") }
    flow.waitFor(what = "nothing kept") { drafts().isEmpty() && blobs().isEmpty() }
    assertTrue(queued().isEmpty())
  }

  @Test
  fun aDraftLeftAfterThePageWasOpenedIsListedWhenThePageIsOpenedAgain() {
    // The field script's order: open the page, download, open on the map, place, Back, Collections, page.
    openMapWithPhotoForm()
    flow.placePointAtCrosshair()
    leaveForm()
    flow.reopenCollectionPage()
    flow.waitForTag("collection.draft")
    Screenshots.captureScreen("collection-page-with-draft")
  }

  @Test
  fun theDraftsChipOnTheCollectionCardOpensTheDraftsNotTheMap() {
    openMapWithPhotoForm()
    flow.placePointAtCrosshair()
    leaveForm()
    if (flow.hasTag("map.back")) flow.tap("map.back")
    flow.waitForTag("collections.drafts")
    flow.tap("collections.drafts")
    flow.waitForTag("collection.draft")
    assertFalse("the map must not open", flow.hasTag("map.back"))
  }

  @Test
  fun theCollectionsListIsNotReachableWhileAFormIsOpenSoItCannotBeReplaced() {
    openMapWithPhotoForm()
    flow.placePointAtCrosshair()
    flow.waitForTag("form.submit")
    assertFalse(flow.hasTag("collections.list"))
    assertFalse(flow.hasTag("collections.account"))
    leaveForm()
    flow.waitFor(what = "the form to close") { !flow.hasTag("capture.form") }
    assertFalse(flow.hasTag("collections.list"))
  }

  @Test
  fun signingOutAsksFirstAndSaysSigningInNeedsAConnection() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.waitForCollectionList()
    flow.tap("collections.account")
    flow.waitForTag("account.sign_out")
    compose.onNodeWithTag("account.sign_out").performScrollTo()
    flow.tap("account.sign_out")
    flow.waitForTag("signout.dialog")
    Screenshots.captureScreen("sign-out-confirm")
    flow.tap("signout.cancel")
    flow.waitFor(what = "the dialog to close") { !flow.hasTag("signout.dialog") }
    assertTrue(flow.hasTag("screen.account"))
    flow.waitForTag("account.sign_out")
    compose.onNodeWithTag("account.sign_out").performScrollTo()
    flow.tap("account.sign_out")
    flow.tap("signout.confirm")
    flow.waitForTag("screen.signin")
    assertTrue(compose.onAllNodesWithTag("collections.list").fetchSemanticsNodes().isEmpty())
  }
}
