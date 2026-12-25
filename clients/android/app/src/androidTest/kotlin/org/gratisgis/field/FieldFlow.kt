// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.junit4.ComposeTestRule
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ApplicationProvider
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.core.location.ManualLocationSource
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.feature.map.MapTestHooks

/**
 * The taps every end-to-end test repeats, written once: the way a person
 * reaches a form is the Collections tab, the collection's page, the map,
 * Add, a layer and a place. Nothing here reaches around the screens.
 */
class FieldFlow(private val compose: ComposeTestRule) {

  val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  val ids = FixturePortal.Ids

  init {
    // A download asks for the notification permission as it starts (Android 13 and up). Granted up front
    // so no system dialog covers the app under test.
    runCatching {
      androidx.test.platform.app.InstrumentationRegistry.getInstrumentation().uiAutomation
        .grantRuntimePermission(app.packageName, android.Manifest.permission.POST_NOTIFICATIONS)
    }
  }

  /**
   * Wait for the Compose tree to settle. Compose's own Espresso idle sync can throw "performMeasureAndLayout
   * called during measure layout" when its check lands inside a layout pass (the map's view sits in that
   * tree). That is the harness colliding with itself, not the screen under test, so only that one message is
   * tried again, and each time is logged. Any other failure goes straight up.
   */
  fun settle() {
    var attempt = 0
    while (true) {
      try {
        compose.fieldSettle()
        return
      } catch (e: RuntimeException) {
        val racing = generateSequence<Throwable>(e) { it.cause }
          .any { it is IllegalArgumentException && it.message?.contains("performMeasureAndLayout called during measure layout") == true }
        if (!racing || ++attempt > 5) throw e
        android.util.Log.w("FieldFlow", "idle sync hit a layout pass (attempt $attempt), trying again", e)
        Thread.sleep(250)
      }
    }
  }

  /**
   * Move Compose's clock on while waiting. A `delay` in app code runs on that clock, and when the map is idle and
   * Compose has no frame to draw the clock does not move, so the delay never fires and the test waits on a
   * screen that is itself waiting (#1785, first seen as the in-view list read stalling at its 120 ms wait).
   * The step is skipped, and logged once, when the wait runs on the main thread, because the clock cannot be moved
   * from there. It is otherwise taken with no catch, so anything it throws, such as a crash in code the step ran,
   * goes straight up to the test.
   */
  private fun stepClock() {
    if (android.os.Looper.myLooper() == android.os.Looper.getMainLooper()) {
      if (!loggedMainThreadSkip) {
        loggedMainThreadSkip = true
        android.util.Log.w("FieldFlow", "waiting on the main thread, so the clock is not stepped")
      }
      return
    }
    compose.mainClock.advanceTimeBy(CLOCK_STEP_MS)
  }

  private var loggedMainThreadSkip = false

  fun waitFor(timeoutMs: Long = 60_000, what: String = "condition", condition: () -> Boolean) {
    val deadline = System.currentTimeMillis() + timeoutMs
    while (System.currentTimeMillis() < deadline) {
      settle()
      if (condition()) return
      stepClock()
      Thread.sleep(250)
    }
    throw AssertionError("Timed out waiting for $what${tagsOnScreen()}")
  }

  /**
   * What is on screen when a wait runs out: the test tags of every node, so a repeat of a rare failure shows whether
   * the test was still on the form or somewhere else. Whatever goes wrong while collecting them is swallowed and
   * left out, so this can never replace or hide the timeout itself.
   */
  private fun tagsOnScreen(): String = try {
    val tags = compose.onAllNodes(SemanticsMatcher.keyIsDefined(SemanticsProperties.TestTag)).fetchSemanticsNodes()
      .mapNotNull { it.config.getOrNull(SemanticsProperties.TestTag) }.distinct().sorted()
    if (tags.isEmpty()) " (no tagged nodes on screen)" else " (tags on screen: ${tags.joinToString(", ")})"
  } catch (e: Throwable) {
    ""
  }

  fun hasTag(tag: String) = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty()

  fun waitForTag(tag: String, timeoutMs: Long = 60_000) = waitFor(timeoutMs, "tag $tag") { hasTag(tag) }

  fun isEnabledNow(tag: String) =
    compose.onAllNodes(hasTestTag(tag) and isEnabled()).fetchSemanticsNodes().isNotEmpty()

  /**
   * Tap once the control is there and enabled. A click on a disabled button is swallowed with no
   * error, so a test that clicked a moment too early (a form still busy, a camera still binding)
   * used to wait out its whole timeout for an effect that could never come.
   */
  fun tap(tag: String) {
    waitFor(what = "tag $tag enabled") { isEnabledNow(tag) }
    // The collection page is taller than the screen: bring the control into view first (a no-op where nothing scrolls).
    val node = compose.onNodeWithTag(tag)
    runCatching { node.performScrollTo() }
    node.performClick()
    settle()
  }

  /**
   * Open the draft on the collection page. A draft with a place shows its preview first, and Continue
   * carries on; a draft with no place (a record on a table) opens at once. [effect] is what shows once
   * the draft's form is open.
   */
  fun openDraft(what: String, timeoutMs: Long = 60_000, effect: () -> Boolean) {
    tapUntil("collection.draft", what, timeoutMs, scroll = true) { effect() || hasTag("draft.continue") }
    if (!effect()) tapUntil("draft.continue", what, timeoutMs, effect = effect)
  }

  /**
   * Tap a control whose effect is visible ([effect]), and tap it again if a slow emulator swallowed
   * the first tap (the control was still sliding in or being laid out). Only for taps that are safe
   * to repeat until they take: opening, navigating. Never for a toggle.
   */
  fun tapUntil(tag: String, what: String, timeoutMs: Long = 60_000, scroll: Boolean = false, effect: () -> Boolean) {
    val deadline = System.currentTimeMillis() + timeoutMs
    var attempt = 0
    while (System.currentTimeMillis() < deadline) {
      if (effect()) return
      if (isEnabledNow(tag)) {
        if (attempt > 0) android.util.Log.w("FieldFlow", "tapUntil: tapping $tag again (attempt ${attempt + 1}) while waiting for $what")
        attempt++
        val node = compose.onNodeWithTag(tag)
        if (scroll) runCatching { node.performScrollTo() }
        node.performClick()
      }
      val retryAt = System.currentTimeMillis() + 8_000
      while (System.currentTimeMillis() < retryAt && System.currentTimeMillis() < deadline) {
        settle()
        if (effect()) return
        Thread.sleep(250)
      }
    }
    throw AssertionError("Timed out waiting for $what${tagsOnScreen()}")
  }

  /**
   * One shot in the open camera: wait for the shutter to be enabled, press it, and wait for the
   * thumbnail [thumbTag]. A shot that fails (the emulated camera hiccups under load) frees the
   * shutter again with no thumbnail, and only then is it pressed again; a shot in flight keeps the
   * shutter disabled, so this can never take two pictures.
   */
  fun shoot(thumbTag: String, timeoutMs: Long = 90_000) {
    val deadline = System.currentTimeMillis() + timeoutMs
    var attempt = 0
    while (System.currentTimeMillis() < deadline) {
      waitFor(what = "shutter enabled") { hasTag(thumbTag) || isEnabledNow("camera.shutter") }
      if (hasTag(thumbTag)) return
      if (attempt > 0) android.util.Log.w("FieldFlow", "shoot: shutter free again with no $thumbTag, pressing it again (attempt ${attempt + 1})")
      attempt++
      compose.onNodeWithTag("camera.shutter").performClick()
      val retryAt = System.currentTimeMillis() + 15_000
      while (System.currentTimeMillis() < retryAt && System.currentTimeMillis() < deadline) {
        settle()
        if (hasTag(thumbTag)) return
        Thread.sleep(250)
      }
    }
    throw AssertionError("Timed out waiting for the thumbnail $thumbTag")
  }

  /** The fixture collection is in the Collections list. */
  fun waitForCollectionList() = waitFor(what = "the collection list") {
    compose.onAllNodesWithText(FixtureSession.portal.collectionTitle).fetchSemanticsNodes().isNotEmpty()
  }

  /** From the Collections list into the fixture collection's page (its overflow button). */
  fun openCollectionPage() {
    waitForCollectionList()
    tap("collections.manage")
    waitForTag("collection.status")
  }

  /** From the Collections list onto the fixture collection's map: a copy on the device opens straight on it. */
  fun openMapFromList() {
    waitForCollectionList()
    compose.onNodeWithText(FixtureSession.portal.collectionTitle).performClick()
    waitForTag("map.view")
  }

  fun isDownloaded(): Boolean =
    runBlocking(Dispatchers.IO) { app.db.collections().get(ids.COLLECTION)?.downloadedAt } != null

  /** On the collection's page: take it offline and wait for the copy to be complete. */
  fun download() {
    // The page's Download opens the map's "Download this area" sheet (records and basemaps in one action), so the
    // records-only download these tests need is the one on the Offline areas screen.
    waitForTag("collection.offline_areas")
    compose.onNodeWithTag("collection.offline_areas").performScrollTo().performClick()
    settle()
    waitForTag("offlineareas.update_data")
    tap("offlineareas.update_data")
    waitFor(what = "the download") { isDownloaded() }
    androidx.test.espresso.Espresso.pressBack()
    waitFor(what = "the download") { isDownloaded() && hasTag("collection.open_map") }
  }

  /** The device position is manual, and the map is offline so it never asks the portal for tiles. */
  fun useManualLocation(): ManualLocationSource {
    val source = ManualLocationSource(permissionGranted = true)
    app.useLocationSource(source)
    return source
  }

  fun goOffline() {
    app.connectivity.setOverride(false)
    FixtureSession.portal.networkDown = true
  }

  fun goOnline() {
    FixtureSession.portal.networkDown = false
    app.connectivity.setOverride(null)
  }

  /** On the collection's page: open it on the map. */
  fun openOnMap() {
    tap("collection.open_map")
    waitForTag("map.view")
    waitForTag("capture.add")
  }

  /** On the map: Add, the layer, and the crosshair for a point. The form opens over the map. */
  fun placePointAtCrosshair(layerKey: String = "points") {
    tap("capture.add")
    tap("capture.template.$layerKey")
    waitFor(what = "the map centre") { MapTestHooks.controller?.cameraCenter?.value != null }
    tap("capture.crosshair")
    expandForm()
  }

  /** The form opens at half height over the map; tests that fill fields open it fully, as a person would drag it. */
  fun expandForm() {
    waitForTag("form.sheet.handle")
    tap("form.sheet.handle")
  }

  /** Put a richer form on the bound layer than the fixture serves, as a download would. */
  fun bindForm(schemaJson: String, engineVersion: Int? = null) {
    runBlocking(Dispatchers.IO) {
      app.db.forms().upsert(FormEntity(ids.FORM, schemaJson, engineVersion, java.time.Instant.now().toString()))
    }
    waitFor(what = "a layer bound to the form") {
      runBlocking(Dispatchers.IO) { app.db.layers().forCollection(ids.COLLECTION) }.any { it.boundFormItemId != null }
    }
  }

  /** In the open form: take one picture for a photo question (by default the one named `photo`, or `_attachments` for the record's own photos) and come back. */
  fun takePhoto(question: String = "photo") {
    // The question can be below the fold of the form: scroll to it, as a person would.
    waitForTag("form.photo.add.$question")
    compose.onNodeWithTag("form.photo.add.$question").performScrollTo().performClick()
    waitForTag("screen.camera")
    shoot("camera.thumb.0")
    compose.onNodeWithTag("camera.done").performClick()
    waitForTag("form.submit")
  }

  /** Back on the Collections list (from the map), into the fixture collection's page. */
  fun reopenCollectionPage() {
    if (hasTag("map.back")) tap("map.back")
    openCollectionPage()
  }

  companion object {
    /** How far each wait step moves Compose's clock (see stepClock). */
    private const val CLOCK_STEP_MS = 250L

    /** A form with a photo question, as PhotoCaptureTest uses. */
    /** A form with no photo question: the record's own Photos section is the only way to add one. */
    val NO_PHOTO_FORM = """
      {"schemaVersion":1,"id":"${FixturePortal.Ids.FORM}","title":"Plain survey",
       "questions":[{"id":"name","type":"text","label":"Name"}]}
    """.trimIndent()

    /** A form with a signature and a file question: what an edit used to leave to the web. */
    val FILES_FORM = """
      {"schemaVersion":1,"id":"${FixturePortal.Ids.FORM}","title":"Files survey",
       "questions":[
        {"id":"name","type":"text","label":"Name"},
        {"id":"sig","type":"signature","label":"Sign"},
        {"id":"doc","type":"file","label":"Report"}
       ]}
    """.trimIndent()

    val PHOTO_FORM = """
      {"schemaVersion":1,"id":"${FixturePortal.Ids.FORM}","title":"Photo survey",
       "questions":[
        {"id":"name","type":"text","label":"Name"},
        {"id":"photo","type":"photo","label":"Photo"}
       ]}
    """.trimIndent()
  }
}
