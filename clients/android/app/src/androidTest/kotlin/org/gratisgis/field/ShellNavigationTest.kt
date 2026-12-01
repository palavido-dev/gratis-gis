// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.core.testing.Screenshots
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The app shell against the fixture portal: sign-in handling, the three
 * tabs and every pushed destination. Each screen is saved as a PNG for
 * the CI job to upload.
 */
@RunWith(AndroidJUnit4::class)
class ShellNavigationTest {

  @get:Rule
  val compose = createEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null

  @After
  fun tearDown() {
    scenario?.close()
  }

  private fun waitForTag(tag: String, timeoutMs: Long = 20_000) {
    compose.waitUntil(timeoutMs) { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }
  }

  private fun shot(name: String) {
    compose.waitForIdle()
    Screenshots.captureScreen(name)
  }

  @Test
  fun signedInShowsTheThreeTabsAndTheFixtureCollection() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)

    waitForTag("tab.collections")
    compose.onNodeWithTag("tab.map").assertIsDisplayed()
    compose.onNodeWithTag("tab.outbox").assertIsDisplayed()
    compose.waitUntil(20_000) {
      compose.onAllNodesWithText(FixtureSession.portal.collectionTitle).fetchSemanticsNodes().isNotEmpty()
    }
    shot("shell-collections")

    compose.onNodeWithTag("tab.map").performClick()
    waitForTag("screen.map")
    shot("shell-map")

    compose.onNodeWithTag("tab.outbox").performClick()
    waitForTag("screen.outbox")
    shot("shell-outbox")
  }

  @Test
  fun everyPushedDestinationOpensAndGoesBack() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    waitForTag("tab.map")
    compose.onNodeWithTag("tab.map").performClick()
    waitForTag("screen.map")

    val destinations = listOf(
      "shortcut.form" to "screen.form",
      "shortcut.camera" to "screen.camera",
      "shortcut.feature_details" to "screen.feature_details",
      "shortcut.offline_areas" to "screen.offline_areas",
      "shortcut.account" to "screen.account",
    )
    for ((shortcut, screen) in destinations) {
      compose.onNodeWithTag(shortcut).performClick()
      waitForTag(screen)
      compose.onNodeWithTag(screen).assertIsDisplayed()
      shot("shell-" + screen.removePrefix("screen."))
      compose.onNodeWithTag("nav.back").performClick()
      waitForTag("screen.map")
    }
  }

  @Test
  fun theSignInRedirectStillCompletesAgainstTheFixtureTokenEndpoint() {
    FixtureSession.install(signedIn = false)
    val context = ApplicationProvider.getApplicationContext<FieldApplication>()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    waitForTag("screen.signin", 20_000)
    // What AuthCallbackActivity does after the browser: bring the
    // running (singleTop) activity forward with the redirect as data.
    val redirect = Uri.parse("gratisgis://auth-callback?code=fixture-code&state=${FixtureSession.PENDING_STATE}")
    // MAIN + LAUNCHER, like the intent AuthCallbackActivity forwards and
    // like the one ActivityScenario launched with: the scenario only
    // follows an activity whose intent still matches its own.
    scenario!!.onActivity { activity ->
      activity.startActivity(
        Intent.makeMainActivity(ComponentName(context, MainActivity::class.java)).setData(redirect),
      )
    }

    // The redirect is exchanged at the fixture token endpoint, the
    // session becomes signed in and the shell appears.
    waitForTag("tab.collections")
    compose.waitUntil(20_000) {
      compose.onAllNodesWithText(FixtureSession.portal.collectionTitle).fetchSemanticsNodes().isNotEmpty()
    }
    val tokenCalls = FixtureSession.portal.requestsTo("/protocol/openid-connect/token")
    check(tokenCalls.size == 1) { "expected one token exchange, saw ${tokenCalls.size}" }
    val form = tokenCalls.single().body.orEmpty()
    check("grant_type=authorization_code" in form) { "wrong grant: $form" }
    check("code=fixture-code" in form) { "redirect code was not exchanged: $form" }
    check("code_verifier=${FixtureSession.PENDING_VERIFIER}" in form) { "PKCE verifier was not sent: $form" }
    shot("shell-after-signin")
  }
}
