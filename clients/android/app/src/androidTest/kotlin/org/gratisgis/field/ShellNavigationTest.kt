// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.content.ComponentName
import android.content.Intent
import android.net.Uri
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.unit.dp
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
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
 * Collections home, the map it opens and every pushed destination. Each screen is saved as a PNG for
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
    ApplicationProvider.getApplicationContext<FieldApplication>().connectivity.setOverride(null)
  }

  private fun waitForTag(tag: String, timeoutMs: Long = 20_000) {
    compose.waitUntil(timeoutMs) { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }
  }

  private fun shot(name: String) {
    compose.waitForIdle()
    Screenshots.captureScreen(name)
  }

  @Test
  fun signedInShowsTheCollectionsHomeAndReachesTheMapAndOutbox() {
    FixtureSession.install(signedIn = true)
    // The map is opened online only from the collection's page, which needs a connection.
    ApplicationProvider.getApplicationContext<FieldApplication>().connectivity.setOverride(true)
    scenario = ActivityScenario.launch(MainActivity::class.java)

    waitForTag("collections.list")
    compose.onNodeWithTag("collections.account").assertIsDisplayed()
    compose.onNodeWithTag("collections.outbox").assertIsDisplayed()
    compose.waitUntil(20_000) {
      compose.onAllNodesWithText(FixtureSession.portal.collectionTitle).fetchSemanticsNodes().isNotEmpty()
    }
    shot("shell-collections")

    // Nothing is on the device yet, so the row opens the collection's page; from there the map, online only.
    compose.onNodeWithText(FixtureSession.portal.collectionTitle).performClick()
    waitForTag("collection.open_online")
    shot("shell-collection-page")
    compose.onNodeWithTag("collection.open_online").performClick()
    waitForTag("screen.map")
    shot("shell-map")

    compose.onNodeWithTag("map.back").performClick()
    waitForTag("collections.outbox")
    compose.onNodeWithTag("collections.outbox").performClick()
    waitForTag("screen.outbox")
    shot("shell-outbox")
  }

  @Test
  fun aCollectionIsACardWithAThumbnailStatusDotAndAManageChip() {
    FixtureSession.install(signedIn = true)
    ApplicationProvider.getApplicationContext<FieldApplication>().connectivity.setOverride(true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    waitForTag("collections.list")
    waitForTag("collections.item")
    // The card reads as one item, so the tile and the dot sit inside its merged node: look at the unmerged tree.
    compose.waitUntil(20_000) { compose.onAllNodesWithTag("collections.thumb", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty() }
    // Nothing is on the device yet: a grey dot, and a chip as tall as a finger that opens the page.
    compose.onNodeWithTag("collections.dot.off", useUnmergedTree = true).assertIsDisplayed()
    // The state is also said in words, so it does not rest on colour.
    compose.onNodeWithTag("collections.state.off").assertIsDisplayed()
    val chip = compose.onNodeWithTag("collections.manage").getBoundsInRoot()
    org.junit.Assert.assertTrue("the chip is at least 36dp tall, was ${chip.bottom - chip.top}", chip.bottom - chip.top >= 36.dp)
    shot("shell-collection-card")
    compose.onNodeWithTag("collections.manage").performClick()
    // The same page the row opens for a collection that is not on the device yet.
    waitForTag("collection.open_online")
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
    waitForTag("collections.list")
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
