// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.espresso.Espresso
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.lifecycle.Lifecycle
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The system Back button and the map's back arrow: Back on a bare map goes
 * to the Collections list, the arrow hides while a placement is under way,
 * and Back on the list leaves the app.
 */
@RunWith(AndroidJUnit4::class)
class BackNavigationTest {

  @get:Rule
  val compose = createEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val flow by lazy { FieldFlow(compose) }

  @After
  fun tearDown() {
    scenario?.close()
  }

  private fun openMap() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    flow.openOnMap()
  }

  @Test
  fun backOnABareMapReturnsToTheList() {
    openMap()
    assertTrue(flow.hasTag("map.back"))
    Espresso.pressBack()
    flow.waitForTag("collections.list")
    assertFalse(flow.hasTag("map.view"))
  }

  @Test
  fun theMapsArrowIsHiddenWhileAFeatureIsBeingPlaced() {
    openMap()
    flow.tap("capture.add")
    flow.tap("capture.template.lines")
    flow.waitFor(what = "the arrow to go while placing") { !flow.hasTag("map.back") }
    assertFalse(flow.hasTag("collections.list"))
  }

  @Test
  fun backOnTheListLeavesTheApp() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.waitForTag("collections.list")
    Espresso.pressBackUnconditionally()
    flow.waitFor(what = "the app to close") { scenario!!.state == Lifecycle.State.DESTROYED }
  }
}
