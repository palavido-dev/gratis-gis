// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.assertContentDescriptionContains
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.gratisgis.field.feature.map.MapTestHooks
import org.junit.After
import org.junit.Assert.assertNotNull
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Cards open the thing, not a page: a form-only collection with one form opens a new survey, and a
 * downloaded map follows the connection (to its copy when it drops, with an offer to go live when it returns).
 */
@RunWith(AndroidJUnit4::class)
class CardEntryTest {

  @get:Rule
  val compose = fieldEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val flow by lazy { FieldFlow(compose) }

  @After
  fun tearDown() {
    scenario?.close()
    flow.app.connectivity.setOverride(null)
    FixtureSession.portal.networkDown = false
  }

  private val formTitle = "Fixture crew check-in"

  private fun startWithFormOnlyCollection() {
    FixtureSession.install(signedIn = true)
    FixtureSession.portal.formFirstCollection = true
    flow.app.connectivity.setOverride(true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.waitFor(what = "the form-only collection") {
      compose.onAllNodesWithText(formTitle).fetchSemanticsNodes().isNotEmpty()
    }
  }

  @Test
  fun aFormOnlyCardOpensANewSurveyStraightAway() {
    startWithFormOnlyCollection()
    compose.onNodeWithText(formTitle).performClick()
    // No collection page in between: the form itself.
    flow.waitForTag("form.input.name")
    org.junit.Assert.assertFalse(flow.hasTag("collection.status"))
  }

  @Test
  fun theNewSurveyButtonOfACollectionNotOnThePhoneOpensTheFormInOneTap() {
    startWithFormOnlyCollection()
    // Offline the card cannot fetch the form, so it opens the collection's page.
    flow.app.connectivity.setOverride(false)
    compose.onNodeWithText(formTitle).performClick()
    flow.waitForTag("collection.start_online")
    // The connection is back: one tap fetches the form and opens it, with no second tap on a second button.
    flow.app.connectivity.setOverride(true)
    flow.waitFor(what = "the New survey button to be on") {
      runCatching { compose.onNodeWithTag("collection.start_online").assertIsEnabled() }.isSuccess
    }
    compose.onNodeWithTag("collection.start_online").performClick()
    flow.waitForTag("form.input.name")
  }

  @Test
  fun aSubmittedSurveyIsListedUnderSubmissions() {
    startWithFormOnlyCollection()
    compose.onNodeWithText(formTitle).performClick()
    flow.waitForTag("form.input.name")
    compose.onNodeWithTag("form.input.name").performTextInput("Crew A")
    // The form lifts itself clear of the keyboard while it slides in, which moves the Submit button; a tap that lands
    // mid slide misses it and nothing happens. Close the keyboard and settle first, so the button is where it stays.
    flow.settle()
    androidx.test.espresso.Espresso.closeSoftKeyboard()
    flow.settle()
    flow.tap("form.submit")
    // Submitting closes the form and lands back on the list.
    flow.waitForTag("collections.list")
    flow.waitForTag("collections.submissions")
    flow.tap("collections.submissions")
    flow.waitForTag("submissions.list")
  }

  @Test
  fun aDownloadedMapMovesToItsCopyWhenTheConnectionDropsAndOffersLiveWhenItReturns() {
    FixtureSession.install(signedIn = true)
    flow.app.connectivity.setOverride(true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    flow.openOnMap()
    // Downloaded and online: the copy, with the pill to flip to live.
    flow.waitForTag("map.copy_pill")

    flow.goOffline()
    flow.waitFor(what = "the pill to say the connection was lost") {
      try {
        compose.onNodeWithTag("map.copy_pill").assertContentDescriptionContains("Connection lost", substring = true)
        true
      } catch (_: AssertionError) {
        false
      }
    }

    // The connection returns: the map stays on the copy and offers to go live.
    FixtureSession.portal.networkDown = false
    flow.app.connectivity.setOverride(true)
    flow.waitFor(what = "the pill to offer live") {
      try {
        compose.onNodeWithTag("map.copy_pill").assertContentDescriptionContains("Back online", substring = true)
        true
      } catch (_: AssertionError) {
        false
      }
    }
    flow.tap("map.copy_pill")
    flow.waitForTag("map.online_only")
    flow.waitFor(what = "the layers drawn from the portal") {
      MapTestHooks.controller?.vectorTileUrl("${flow.ids.DATA_LAYER}/points") != null
    }
    assertNotNull(MapTestHooks.controller)
  }
}
