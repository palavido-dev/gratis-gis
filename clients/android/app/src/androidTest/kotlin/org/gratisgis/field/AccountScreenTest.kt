// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.offline.StorageModel
import org.gratisgis.field.feature.offline.StorageReader
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/**
 * Screen 1l against the fixture portal: who is signed in, the storage
 * the device holds per collection (checked against what Room really
 * holds), Share diagnostics, and Sign out.
 */
@RunWith(AndroidJUnit4::class)
class AccountScreenTest {

  @get:Rule
  val compose = fieldEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val flow by lazy { FieldFlow(compose) }
  private val app get() = flow.app
  private val collectionId get() = flow.ids.COLLECTION

  @Before
  fun launchAndDownload() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    // The collection's page is pushed over the tabs: go back to them.
    flow.tap("nav.back")
    openAccount()
  }

  @After
  fun tearDown() {
    scenario?.close()
    app.diagnosticsShare = null
    app.settings.leftHanded = false
    app.settings.themeMode = org.gratisgis.field.core.design.ThemeMode.System
    app.settings.keepScreenOn = false
  }

  private fun tapInPage(tag: String) {
    flow.waitForTag(tag)
    compose.onNodeWithTag(tag).performScrollTo().performClick()
    flow.settle()
  }

  private fun openAccount() {
    flow.tap("collections.account")
    flow.waitForTag("screen.account")
    flow.waitForTag("account.storage.total")
  }

  private fun queueRow(properties: String) {
    val scope = checkNotNull(app.accountScope())
    runBlocking(Dispatchers.IO) {
      app.db.queue().upsert(
        QueueEntity(
          id = "r1", collectionId = collectionId, op = "update", dataLayerId = flow.ids.DATA_LAYER, layerKey = "points",
          globalId = "g1", geometryJson = null, propertiesJson = properties, queuedAt = "2026-12-03T08:00:00Z",
          schemaHash = "fixture", syncStatus = "pending", failureJson = null, lastAttemptAt = null, retryCount = null,
          ownerUserId = scope.userId, baseObservationId = "obs-old", portal = scope.portal,
        ),
      )
    }
  }

  @Test
  fun showsWhoIsSignedInAndThePortal() {
    compose.onNodeWithTag("account.portal").assertTextEquals("fixture.gratisgis.test")
    flow.waitForTag("account.name")
    Screenshots.captureScreen("account-storage")
  }

  @Test
  fun storageTotalsMatchWhatTheDeviceReallyHolds() {
    val report = runBlocking { StorageReader.read(app.offlineEnvironment) }
    val mine = report.collections.single { it.collectionId == collectionId }

    // Maps: the one downloaded package.
    assertEquals(FixtureSession.portal.basemapBytes().size.toLong(), mine.mapsBytes)
    // Data: every cached feature's JSON, counted here in Kotlin, not by the same SQL.
    val featureBytes = runBlocking(Dispatchers.IO) {
      flow.ids.LAYER_KEYS.sumOf { key ->
        app.db.features().forLayer(collectionId, flow.ids.DATA_LAYER, key).sumOf { it.featureJson.toByteArray().size.toLong() }
      }
    }
    assertTrue(featureBytes > 0)
    assertEquals(featureBytes, mine.dataBytes)
    assertTrue("the collection item, layer schemas and the bound form count as schema", mine.schemaBytes > 0)
    assertEquals(0L, mine.unsentBytes)
    assertEquals(0L, report.otherBytes)

    compose.onNodeWithTag("account.storage.total").assertTextContains(StorageModel.formatBytes(report.totalBytes), substring = true)
    flow.waitForTag("account.storage.collection.$collectionId")
    flow.waitForTag("account.storage.bar")
  }

  @Test
  fun editsWaitingToSendCountAsUnsentAndAreNamedBesideSignOut() {
    queueRow("""{"name":"${"x".repeat(3000)}"}""")
    flow.waitForTag("account.unsent")
    flow.waitFor(what = "the unsent slice") {
      runBlocking { StorageReader.read(app.offlineEnvironment) }.unsentBytes >= 3000 &&
        runCatching { compose.onNodeWithTag("account.legend.unsent").assertTextContains("KB", substring = true) }.isSuccess
    }
    compose.onNodeWithTag("account.unsent").assertTextContains("1 edit is still waiting", substring = true)
    Screenshots.captureScreen("account-unsent")
  }

  @Test
  fun shareDiagnosticsWritesAFileThatLeavesOutWhatWasCollected() {
    queueRow("""{"name":"Private value"}""")
    var shared: File? = null
    app.diagnosticsShare = { _, file -> shared = file }

    tapInPage("account.diagnostics")
    flow.waitFor(what = "the diagnostics file") { shared != null }
    flow.waitForTag("account.diagnostics.done")

    val text = checkNotNull(shared).readText()
    assertNotNull(shared)
    assertTrue(text.startsWith("GratisGIS Field diagnostics"))
    assertTrue(text.contains("Portal: fixture.gratisgis.test"))
    assertTrue(text.contains("Collections on this device: 1"))
    assertTrue(text.contains("Queue (1 rows)"))
    assertTrue(text.contains("pending: 1"))
    assertFalse(text.contains("Private value"))
    assertFalse(text.contains("eyJ"))
    assertFalse(text.contains("Bearer ey"))
  }

  @Test
  fun signOutAsksFirstAndReturnsToTheSignInScreen() {
    tapInPage("account.sign_out")
    flow.waitForTag("signout.dialog")
    flow.tap("signout.cancel")
    flow.waitFor(what = "the dialog to close") { !flow.hasTag("signout.dialog") }
    assertTrue(flow.hasTag("screen.account"))

    tapInPage("account.sign_out")
    flow.tap("signout.confirm")
    flow.waitForTag("screen.signin")
  }

  @Test
  fun signOutStillWorksWhenTheSessionIsAlreadyGone() {
    // The sign-in server refused the session: the phone has forgotten its tokens, while the screens stay up for work in progress.
    app.auth.signOut(endAtServer = false)
    assertFalse(app.auth.isSignedIn)
    flow.tap("nav.back")
    openAccount()
    tapInPage("account.sign_out")
    flow.waitForTag("signout.dialog")
    flow.tap("signout.confirm")
    flow.waitForTag("screen.signin")
  }

  @Test
  fun theLeftHandedSwitchIsSavedOnTheDevice() {
    assertFalse(app.settings.leftHanded)
    compose.onNodeWithTag("account.left_handed").performScrollTo().performClick()
    flow.waitFor(what = "the left-handed setting to be saved") { app.settings.leftHanded }
    compose.onNodeWithTag("account.left_handed").performClick()
    flow.waitFor(what = "the left-handed setting to be cleared") { !app.settings.leftHanded }
  }

  @Test
  fun theThemeChoiceIsSavedOnTheDevice() {
    assertEquals(org.gratisgis.field.core.design.ThemeMode.System, app.settings.themeMode)
    compose.onNodeWithTag("account.theme.Dark").performScrollTo().performClick()
    flow.waitFor(what = "dark to be saved") { app.settings.themeMode == org.gratisgis.field.core.design.ThemeMode.Dark }
    compose.onNodeWithTag("account.theme.Light").performScrollTo().performClick()
    flow.waitFor(what = "light to be saved") { app.settings.themeMode == org.gratisgis.field.core.design.ThemeMode.Light }
  }

  @Test
  fun keepTheScreenOnIsSavedAndHoldsTheWindowFlag() {
    assertFalse(app.settings.keepScreenOn)
    compose.onNodeWithTag("account.keep_awake").performScrollTo().performClick()
    flow.waitFor(what = "keep screen on to be saved") { app.settings.keepScreenOn }
    flow.waitFor(what = "the window to stay awake") {
      var on = false
      scenario?.onActivity { on = (it.window.attributes.flags and android.view.WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) != 0 }
      on
    }
  }

  @Test
  fun snapToFeaturesIsOnAndCanBeSwitchedOff() {
    assertTrue(app.settings.snapToFeatures)
    compose.onNodeWithTag("account.snap").performScrollTo().performClick()
    flow.waitFor(what = "snap to be saved off") { !app.settings.snapToFeatures }
  }
}
