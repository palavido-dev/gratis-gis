// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.test.SemanticsMatcher
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.After
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * "Back to the previous view" in the records-in-view list: it appears after Zoom, one tap uses it up, and it does not
 * outlive the list when the list is closed.
 */
@RunWith(AndroidJUnit4::class)
class RecordsInViewBackTest {

  @get:Rule
  val compose = createEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val flow by lazy { FieldFlow(compose) }

  @After
  fun tearDown() {
    scenario?.close()
    flow.app.connectivity.setOverride(null)
  }

  private fun openList() {
    FixtureSession.install(signedIn = true)
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    flow.openOnMap()
    flow.tap("map.list")
    flow.waitForTag("inview.list")
  }

  private fun zoomOnFirstRow() {
    val rowTag = SemanticsMatcher("a row of the list") { n ->
      n.config.getOrNull(SemanticsProperties.TestTag)?.startsWith("inview.row.") == true
    }
    flow.waitFor(what = "a row") { compose.onAllNodes(rowTag).fetchSemanticsNodes().isNotEmpty() }
    compose.onAllNodes(rowTag)[0].performClick()
    flow.settle()
    flow.waitForTag("inview.zoom")
    compose.onNodeWithTag("inview.zoom").performScrollTo().performClick()
    flow.settle()
  }

  @Test
  fun zoomOffersBackAndOneTapUsesItUp() {
    openList()
    assertFalse("Back is offered before any Zoom", flow.hasTag("inview.back"))
    zoomOnFirstRow()
    flow.waitForTag("inview.back")
    flow.tap("inview.back")
    flow.waitFor(what = "Back to go away") { !flow.hasTag("inview.back") }
    assertTrue("the list is still there after Back", flow.hasTag("inview.list"))
  }

  @Test
  fun backDoesNotOutliveTheListWhenItIsClosed() {
    openList()
    zoomOnFirstRow()
    flow.waitForTag("inview.back")
    // Closed with the system Back, not the X.
    // Zoom animates the camera; a press during the animation is not what a person does, so wait for it to rest.
    val controller = checkNotNull(org.gratisgis.field.feature.map.MapTestHooks.controller)
    var last = controller.zoom.value
    var steadySince = System.currentTimeMillis()
    flow.waitFor(timeoutMs = 30_000, what = "the camera to settle") {
      val now = controller.zoom.value
      if (now != last) { last = now; steadySince = System.currentTimeMillis() }
      System.currentTimeMillis() - steadySince > 1_500
    }
    flow.settle()
    androidx.test.espresso.Espresso.pressBack()
    flow.waitFor(timeoutMs = 10_000, what = "the list to close after one Back") { !flow.hasTag("inview.sheet") }
    flow.tap("map.list")
    flow.waitForTag("inview.sheet")
    assertFalse("the reopened list still offers Back", flow.hasTag("inview.back"))
  }
}
