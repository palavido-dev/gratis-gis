// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.offline.SavedPortals
import org.junit.After
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The entry screen in its three states: a fresh install (one big button, no address filled in), someone who has signed
 * in before (Continue for the last portal), and the form opened from either. A fresh install must never arrive with an
 * address already in the field.
 */
@RunWith(AndroidJUnit4::class)
class EntryScreenTest {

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

  /** What a phone has the first time the app opens: no portal, no saved portals, nothing cached, not signed in. */
  private fun freshInstall() {
    FixtureSession.install(signedIn = false)
    val settings = ApplicationProvider.getApplicationContext<FieldApplication>().settings
    settings.portalUrl = ""
    settings.portalInfoJson = null
    settings.savedPortalsJson = null
  }

  @Test
  fun aFreshInstallShowsOneBigButtonAndAnEmptyAddress() {
    freshInstall()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    waitForTag("screen.signin")
    waitForTag("signin.start")
    compose.onNodeWithTag("signin.start").assertIsDisplayed()
    compose.onNodeWithTag("signin.scan").assertIsDisplayed()
    compose.onNodeWithTag("signin.demo").assertIsDisplayed()
    assert(compose.onAllNodesWithTag("signin.portal_url").fetchSemanticsNodes().isEmpty()) { "the address field is open on a fresh install" }
    assert(compose.onAllNodesWithTag("signin.continue").fetchSemanticsNodes().isEmpty()) { "Continue shows with no saved portal" }
    shot("entry-first-install")

    // Tapping the button opens the form, with nothing typed in it.
    compose.onNodeWithTag("signin.start").performClick()
    waitForTag("signin.portal_url")
    val typed = compose.onNodeWithTag("signin.portal_url").fetchSemanticsNode().config[SemanticsProperties.EditableText].text
    assert(typed.isEmpty()) { "the address field started with \"$typed\"" }
    compose.onNodeWithTag("signin.button").assertIsDisplayed()
    shot("entry-address-open")
  }

  @Test
  fun aReturningPersonSeesContinueForTheLastPortal() {
    freshInstall()
    val settings = ApplicationProvider.getApplicationContext<FieldApplication>().settings
    settings.portalUrl = "https://gis.fieldteam.example.org"
    settings.savedPortalsJson = SavedPortals.encode(
      SavedPortals.remember(emptyList(), "https://gis.fieldteam.example.org", "Field team", "pat", 1L),
    )
    scenario = ActivityScenario.launch(MainActivity::class.java)
    waitForTag("signin.continue")
    compose.onNodeWithTag("signin.last_portal").assertTextContains("gis.fieldteam.example.org")
    compose.onNodeWithTag("signin.other").assertIsDisplayed()
    compose.onNodeWithTag("signin.scan").assertIsDisplayed()
    assert(compose.onAllNodesWithTag("signin.start").fetchSemanticsNodes().isEmpty())
    shot("entry-welcome-back")

    // "Use a different portal" opens the form, shows the address without its https:// and lists the saved portals.
    compose.onNodeWithTag("signin.other").performClick()
    waitForTag("signin.portal_url")
    compose.onNodeWithTag("signin.portal_url").assertTextContains("gis.fieldteam.example.org")
    waitForTag("saved.portal.gis.fieldteam.example.org")
    shot("entry-different-portal")
  }
}
