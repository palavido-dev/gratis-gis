// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.hasAnyAncestor
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.isEnabled
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.printToString
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onRoot
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performScrollToIndex
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.ktor.client.engine.okhttp.OkHttp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.auth.InMemoryTokenStore
import org.gratisgis.field.feature.auth.TokenSet
import org.json.JSONObject
import org.junit.After
import org.junit.Assume.assumeTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Store listing screenshots (Google Play) from the public demo portal, not the fixture portal: the real basemap,
 * the "Park Amenities Condition Survey (example)" collection and its photos.
 *
 * Only runs from the "Store screenshots" workflow, which passes `storeShots=1` and a session for the demo's public
 * tester account (tokens written by tools/store-screenshots/demo-tokens.mjs, pushed to the device as
 * /data/local/tmp/gg-demo-tokens.json). In every other run it is skipped. It asserts nothing about the app: each shot
 * is its own step, a step that cannot be reached is logged and the others still run, and the test fails at the end
 * naming the steps that were missed, so the artifact has every picture that could be taken.
 *
 * It never submits a record: the outbox picture is of rows seeded straight into the device's queue, with background
 * sending off. The emulator is thrown away after the run.
 */
@RunWith(AndroidJUnit4::class)
class StoreScreenshotsTest {

  @get:Rule
  val compose = createEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val flow by lazy { FieldFlow(compose) }
  private val app get() = flow.app
  // The demo collection that the public tester account can see, and that has map data and photos.
  private val title = "Park Amenities Condition Survey"
  private val missed = mutableListOf<String>()

  @After
  fun tearDown() {
    scenario?.close()
  }

  private fun tagStartsWith(prefix: String) = SemanticsMatcher("test tag starts with $prefix") {
    it.config.getOrNull(SemanticsProperties.TestTag)?.startsWith(prefix) == true
  }

  /** The screen's semantics tree into logcat (tag StoreShots), in pieces the log accepts. The run script saves logcat. */
  private fun logTree(label: String) {
    runCatching {
      val text = compose.onRoot(useUnmergedTree = true).printToString(maxDepth = 40)
      android.util.Log.w("StoreShots", "=== tree $label (${text.length} chars)")
      text.chunked(3000).forEachIndexed { i, piece -> android.util.Log.w("StoreShots", "[$label #$i] $piece") }
    }
  }

  /** Zoom through the map's own controller on the main thread: the zoom buttons only show with an accessibility service on. */
  private fun zoom(out: Boolean) {
    InstrumentationRegistry.getInstrumentation().runOnMainSync {
      val c = org.gratisgis.field.feature.map.MapTestHooks.controller
      if (out) c?.zoomOut() else c?.zoomIn()
    }
    flow.settle()
  }

  private fun step(name: String, block: () -> Unit) {
    logTree("before-$name")
    try {
      block()
    } catch (t: Throwable) {
      logTree("failed-$name")
      android.util.Log.w("StoreShots", "step $name failed", t)
      missed += "$name: ${t.message?.lineSequence()?.firstOrNull()}"
      // Leave a picture of where it stopped, to see why.
      runCatching { Screenshots.captureScreen("zz-stopped-$name") }
    }
  }

  private fun readTokens(): TokenSet {
    val shell = InstrumentationRegistry.getInstrumentation().uiAutomation
    val text = android.os.ParcelFileDescriptor.AutoCloseInputStream(shell.executeShellCommand("cat /data/local/tmp/gg-demo-tokens.json"))
      .use { String(it.readBytes()) }
    val j = JSONObject(text)
    return TokenSet(
      accessToken = j.getString("accessToken"),
      refreshToken = j.optString("refreshToken").ifBlank { null },
      idToken = j.optString("idToken").ifBlank { null },
      expiresAtMs = j.getLong("expiresAtMs"),
      scope = j.optString("scope").ifBlank { null },
    )
  }

  /** `GET /api/portal-info`, on a worker thread (the test thread may not use the network on some builds). */
  private fun readPortalInfo(portalUrl: String): String {
    var text: String? = null
    var failure: Throwable? = null
    val worker = Thread {
      try {
        val c = java.net.URL("${portalUrl.trimEnd('/')}/api/portal-info").openConnection() as java.net.HttpURLConnection
        c.connectTimeout = 30_000
        c.readTimeout = 30_000
        text = c.inputStream.bufferedReader().use { it.readText() }
      } catch (t: Throwable) {
        failure = t
      }
    }
    worker.start()
    worker.join(60_000)
    val body = text ?: throw AssertionError("Could not read $portalUrl/api/portal-info from the emulator: ${failure ?: "timed out"}")
    // Fail here, with the reason, if the portal's answer is no longer what the app expects.
    val json = JSONObject(body)
    check(json.getJSONObject("auth").getString("issuer").isNotBlank()) { "portal-info has no auth.issuer" }
    check(json.getJSONObject("api").getString("baseUrl").isNotBlank()) { "portal-info has no api.baseUrl" }
    return body
  }

  /** Wait with the screen untouched, for the map's tiles to arrive over a slow emulator. */
  private fun letTilesDraw(ms: Long = 12_000) {
    val end = System.currentTimeMillis() + ms
    while (System.currentTimeMillis() < end) {
      flow.settle()
      Thread.sleep(500)
    }
  }

  /**
   * The app's own part of the screen as a PNG for the artifact: on a tablet the launcher's dock is drawn under the app,
   * and a store picture must not show it, so the picture is cut at the app window's foot. Written through the shell
   * user, like [Screenshots], so it survives the app being uninstalled.
   */
  private fun shot(name: String) {
    val ua = InstrumentationRegistry.getInstrumentation().uiAutomation
    // Listing the windows needs this flag.
    runCatching { ua.serviceInfo = ua.serviceInfo.also { it.flags = it.flags or android.accessibilityservice.AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS } }
    val full = ua.takeScreenshot()
    val bounds = android.graphics.Rect()
    ua.rootInActiveWindow?.getBoundsInScreen(bounds)
    var bottom = if (bounds.bottom in 1 until full.height) bounds.bottom else full.height
    // A tablet's taskbar (the dock of app icons) is a system window along the bottom that the app window runs under, so the
    // app window's own bounds do not cut it off: cut above the top of any other window that sits along the bottom edge.
    val own = app.packageName
    val seen = mutableListOf<String>()
    runCatching { ua.windows }.getOrNull()?.forEach { w ->
      val r = android.graphics.Rect()
      w.getBoundsInScreen(r)
      seen += "${w.type}:${w.root?.packageName}:$r"
      val along = r.top >= full.height / 2 && r.bottom >= full.height - 8 && r.height() < full.height / 3
      if (along && w.root?.packageName?.toString() != own && r.top < bottom) bottom = r.top
    }
    android.util.Log.w("StoreShots", "shot $name: screen ${full.width}x${full.height}, app window $bounds, windows $seen, cut at $bottom")
    val img = if (bottom < full.height) android.graphics.Bitmap.createBitmap(full, 0, 0, full.width, bottom) else full
    val png = java.io.ByteArrayOutputStream().also { img.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
    val safe = name.replace(Regex("[^A-Za-z0-9._-]"), "_")
    // The shell command is split on spaces with no quote handling, so no `sh -c '...'`: make the folder, then dd the bytes in.
    android.os.ParcelFileDescriptor.AutoCloseInputStream(ua.executeShellCommand("mkdir -p ${Screenshots.DIR}")).use { it.readBytes() }
    val fds = ua.executeShellCommandRw("dd of=${Screenshots.DIR}/$safe.png")
    android.os.ParcelFileDescriptor.AutoCloseOutputStream(fds[1]).use { it.write(png) }
    android.os.ParcelFileDescriptor.AutoCloseInputStream(fds[0]).use { it.readBytes() }
  }

  @Test
  fun storeScreenshots() {
    val args = InstrumentationRegistry.getArguments()
    assumeTrue("Only for the Store screenshots workflow", args.getString("storeShots") == "1")
    // Location allowed, as it is for a person using the app: no "Location is off" banner in the pictures.
    val ua = InstrumentationRegistry.getInstrumentation().uiAutomation
    val pkg = app.packageName
    for (permission in listOf("android.permission.ACCESS_FINE_LOCATION", "android.permission.ACCESS_COARSE_LOCATION")) {
      runCatching { ua.grantRuntimePermission(pkg, permission) }
    }
    val portalUrl = args.getString("portalUrl") ?: "https://demo.gratisgis.org"

    // The real portal, the real network, a session made before the run. Wipe the device's copy first.
    runBlocking(Dispatchers.IO) { app.db.clearAllTables() }
    org.gratisgis.field.feature.map.PrefsCameraMemory(app).clearAll()
    app.backgroundDrainEnabled = false
    val store = InMemoryTokenStore().also { it.save(readTokens()) }
    // A returning user's app already knows the portal (its sign-in server and API address), so a session with no cached
    // portal info lands on the sign-in screen. Read it once, as the app would on first contact.
    val portalInfo = readPortalInfo(portalUrl)
    app.useTestPortal(portalUrl = portalUrl, portalInfoJson = portalInfo, tokenStore = store, engineFactory = { OkHttp.create() })
    scenario = ActivityScenario.launch(MainActivity::class.java)

    var downloaded = false
    step("collections") {
      flow.waitFor(timeoutMs = 120_000, what = "the collection list") {
        compose.onAllNodesWithText(title, substring = true).fetchSemanticsNodes().isNotEmpty()
      }
      // The list fills in as the portal answers: wait for several collections to show, so the first picture is not a list of one.
      val listDeadline = System.currentTimeMillis() + 45_000
      while (compose.onAllNodesWithTag("collections.item").fetchSemanticsNodes().size < 3 && System.currentTimeMillis() < listDeadline) {
        Thread.sleep(2_000)
      }
      android.util.Log.w("StoreShots", "collections listed: ${compose.onAllNodesWithTag("collections.item").fetchSemanticsNodes().size}")
      flow.settle()
      Thread.sleep(3_000)
      shot("01-collections")
    }

    step("download") {
      // The card opens the live map for a map collection and its page otherwise (or when offline): take either.
      compose.onAllNodesWithText(title, substring = true).onFirst().performClick()
      flow.waitFor(timeoutMs = 120_000, what = "the collection page or the map") { flow.hasTag("collection.status") || flow.hasTag("map.view") }
      if (!flow.hasTag("collection.status")) {
        // On the map: back to the list, then this card's own chip (the list has one chip per card) opens the page.
        flow.tap("map.back")
        flow.waitFor(what = "the list again") { compose.onAllNodesWithText(title, substring = true).fetchSemanticsNodes().isNotEmpty() }
        compose.onAllNodes(hasTestTag("collections.manage") and hasAnyAncestor(hasText(title, substring = true))).onFirst().performClick()
        flow.waitForTag("collection.status")
      }
      flow.waitForTag("collection.offline_areas")
      compose.onNodeWithTag("collection.offline_areas").performScrollTo().performClick()
      flow.settle()
      flow.waitForTag("offlineareas.update_data")
      flow.tap("offlineareas.update_data")
      flow.waitFor(timeoutMs = 180_000, what = "the download") {
        runBlocking(Dispatchers.IO) { app.db.collections().all().firstOrNull()?.downloadedAt } != null
      }
      downloaded = true
      // The shell's back key: Espresso's own back press needs the window to have focus, which it may not right after a download.
      // Once more if the first one lands on a window that is not the app's (a system dialog), until the collection page is back.
      var backs = 0
      while (!flow.hasTag("collection.open_map") && backs < 4) {
        InstrumentationRegistry.getInstrumentation().uiAutomation.executeShellCommand("input keyevent KEYCODE_BACK").close()
        Thread.sleep(2_000)
        flow.settle()
        backs++
      }
      flow.waitForTag("collection.open_map")
    }

    step("map") {
      flow.openOnMap()
      letTilesDraw()
      shot("02-map")
    }

    step("list") {
      // The list only has rows for records in view. If the map shows none, zoom out a step and look again.
      var shown = false
      // Which copy the app thinks it has: a downloaded collection whose owner or portal differs from the account's is read from the portal.
      runCatching {
        val row = runBlocking(Dispatchers.IO) { app.db.collections().all().firstOrNull() }
        android.util.Log.w("StoreShots", "info: collection owner=${row?.ownerUserId} portal=${row?.portal} downloadedAt=${row?.downloadedAt}\naccount=${app.accountScope()}\nonline=${app.connectivity.online.value}")
      }
      // A nudge first: the list reads the view when the map reports that its camera stopped.
      zoom(out = false)
      zoom(out = true)
      letTilesDraw(4_000)
      for (attempt in 0 until 3) {
        flow.tap("map.list")
        flow.waitFor(timeoutMs = 90_000, what = "the list or its empty message") { flow.hasTag("inview.list") || flow.hasTag("inview.empty") }
        if (flow.hasTag("inview.list")) { shown = true; break }
        flow.tap("inview.close")
        zoom(out = true)
        zoom(out = true)
        letTilesDraw(4_000)
      }
      check(shown) { "no records in view after zooming out" }
      Thread.sleep(1_500)
      shot("03-list")
    }

    step("photos") {
      // Not every record has pictures: open records from the list until one shows a photo strip.
      var found = false
      // On the phone the half-height sheet composes only a row or two at a time, and the first one stays expanded with its
      // Details strip under the gesture bar. So walk the list: scroll to each position in turn, take the first row on
      // screen that has not been tried, and skip one whose Details cannot be tapped.
      val visited = mutableSetOf<String>()
      for (k in 0 until 30) {
        if (visited.size >= 12) break
        runCatching { compose.onNodeWithTag("inview.list").performScrollToIndex(k) }
        flow.settle()
        val ids = compose.onAllNodes(tagStartsWith("inview.row.")).fetchSemanticsNodes().mapNotNull { it.config.getOrNull(SemanticsProperties.TestTag) }
        val next = ids.firstOrNull { it !in visited } ?: continue
        visited += next
        val opened = runCatching {
          compose.onNodeWithTag(next).performClick()
          flow.settle()
          flow.waitFor(what = "the Details button") { flow.isEnabledNow("inview.details") }
          runCatching { compose.onNodeWithTag("inview.details").performScrollTo() }
          compose.onNodeWithTag("inview.details").performClick()
          flow.settle()
        }
        if (opened.isFailure) {
          android.util.Log.w("StoreShots", "row $next (scroll $k): Details tap failed: ${opened.exceptionOrNull()?.message}")
          continue
        }
        flow.waitForTag("feature.details")
        val deadline = System.currentTimeMillis() + 8_000
        while (System.currentTimeMillis() < deadline && !flow.hasTag("feature.photos")) { flow.settle(); Thread.sleep(250) }
        // The strip is there before its pictures are: a thumbnail that has not loaded is a grey square. Wait for one to draw.
        val drawn = flow.hasTag("feature.photos") && run {
          val until = System.currentTimeMillis() + 45_000
          while (System.currentTimeMillis() < until && compose.onAllNodes(tagStartsWith("feature.photo.") and SemanticsMatcher("loaded") { n -> n.config.getOrNull(SemanticsProperties.TestTag)?.endsWith(".loaded") == true }, useUnmergedTree = true).fetchSemanticsNodes().isEmpty()) { flow.settle(); Thread.sleep(500) }
          compose.onAllNodes(tagStartsWith("feature.photo.") and SemanticsMatcher("loaded") { n -> n.config.getOrNull(SemanticsProperties.TestTag)?.endsWith(".loaded") == true }, useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
        }
        if (flow.hasTag("feature.photos") && !drawn) android.util.Log.w("StoreShots", "row $next: photo strip never drew a thumbnail")
        if (drawn) {
          Thread.sleep(1_000)
          shot("05-photos")
          found = true
          // The form shot: Amenities is a related layer (added from its park's details, not from +), so the form comes from Edit here.
          if (flow.isEnabledNow("feature.edit")) {
            flow.tap("feature.edit")
            flow.waitForTag("feature.edit.form")
            Thread.sleep(1_500)
            shot("04-form")
            flow.tap("form.back")
            if (flow.hasTag("discard.confirm")) flow.tap("discard.confirm")
            flow.waitForTag("feature.details")
          } else {
            missed += "04-form: Edit is not offered on this record"
          }
        }
        flow.tap("feature.details.close")
        if (found) break
        flow.waitForTag("inview.list")
      }
      check(found) { "no record among the first ${visited.size} in view has photos" }
    }

    step("outbox") {
      seedOutbox()
      // Back to the collections list, then the Outbox.
      // The in-view list is still up from the earlier steps and the record sheet may be too: close what is open first.
      for (tag in listOf("feature.details.close", "inview.close")) if (flow.isEnabledNow(tag)) flow.tap(tag)
      flow.settle()
      var backs = 0
      while (!flow.hasTag("collections.outbox") && backs < 6) {
        if (flow.hasTag("map.back")) flow.tap("map.back")
        else InstrumentationRegistry.getInstrumentation().uiAutomation.executeShellCommand("input keyevent KEYCODE_BACK").close()
        flow.settle()
        Thread.sleep(500)
        backs += 1
      }
      flow.waitForTag("collections.outbox")
      compose.onNodeWithTag("collections.outbox").performClick()
      flow.waitForTag("screen.outbox")
      flow.waitForTag("outbox.list")
      Thread.sleep(1_500)
      shot("06-outbox")
    }

    check(downloaded || missed.isNotEmpty()) { "nothing downloaded and nothing missed" }
    check(missed.isEmpty()) { "Screenshots missed:\n" + missed.joinToString("\n") }
  }

  /** A few edits waiting to send: the first features of the first point layer, rewritten with their own values. */
  private fun seedOutbox() {
    val scope = checkNotNull(app.accountScope()) { "not signed in" }
    runBlocking(Dispatchers.IO) {
      val collection = checkNotNull(app.db.collections().all().firstOrNull()) { "no collection on the device" }
      val layers = app.db.layers().forCollection(collection.id)
      val layer = layers.firstOrNull { it.geometryType.equals("Point", ignoreCase = true) } ?: layers.first()
      val features = app.db.features().forLayer(collection.id, layer.dataLayerId, layer.layerKey).take(3)
      features.forEachIndexed { i, f ->
        val json = JSONObject(f.featureJson)
        app.db.queue().upsert(
          QueueEntity(
            id = "store-shot-$i", collectionId = collection.id, op = "update", dataLayerId = layer.dataLayerId, layerKey = layer.layerKey,
            globalId = f.globalId, geometryJson = json.optJSONObject("geometry")?.toString(),
            propertiesJson = json.optJSONObject("properties")?.toString() ?: "{}",
            queuedAt = "2026-12-17T0${8 + i}:15:00Z", schemaHash = layer.schemaHash, syncStatus = "pending",
            failureJson = null, lastAttemptAt = null, retryCount = null, ownerUserId = scope.userId, baseObservationId = null,
            portal = scope.portal,
          ),
        )
      }
    }
  }
}
