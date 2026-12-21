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
    // A shape left half drawn by an earlier test would put "Resume unfinished shape?" over this map and take the Back press.
    java.io.File(flow.app.filesDir, "placing-checkpoint.json").delete()
    java.io.File(flow.app.filesDir, "placing-checkpoint.json.tmp").delete()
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

  /**
   * One system Back closes the list. A run once lost its first press, so when it does not close, the failure names the
   * test tags on screen to show what took it.
   */
  @Test
  fun oneSystemBackClosesTheList() {
    openList()
    zoomOnFirstRow()
    flow.waitForTag("inview.back")
    val controller = checkNotNull(org.gratisgis.field.feature.map.MapTestHooks.controller)
    var last = controller.zoom.value
    var steadySince = System.currentTimeMillis()
    flow.waitFor(timeoutMs = 30_000, what = "the camera to settle") {
      val now = controller.zoom.value
      if (now != last) { last = now; steadySince = System.currentTimeMillis() }
      System.currentTimeMillis() - steadySince > 1_500
    }
    flow.settle()
    val before = visibleTags()
    androidx.test.espresso.Espresso.pressBack()
    val deadline = System.currentTimeMillis() + 10_000
    while (System.currentTimeMillis() < deadline && flow.hasTag("inview.sheet")) { flow.settle(); Thread.sleep(250) }
    if (flow.hasTag("inview.sheet")) {
      val after = visibleTags()
      throw AssertionError("one Back did not close the list.\ntags before: $before\ntags after: $after")
    }
  }

  private fun visibleTags(): List<String> =
    compose.onAllNodes(SemanticsMatcher("any tag") { it.config.getOrNull(SemanticsProperties.TestTag) != null })
      .fetchSemanticsNodes().mapNotNull { it.config.getOrNull(SemanticsProperties.TestTag) }.distinct().sorted()

  /** The list is closed without its X (More, Download this area takes the screen): the saved view goes with it. */
  @Test
  fun backDoesNotOutliveTheListWhenItIsClosedAnotherWay() {
    openList()
    zoomOnFirstRow()
    flow.waitForTag("inview.back")
    flow.tap("map.more")
    flow.waitForTag("map.more_sheet")
    flow.tap("more.download_area")
    flow.waitForTag("dlarea.sheet")
    assertFalse("the list is still up under the download sheet", flow.hasTag("inview.sheet"))
    flow.tap("dlarea.close")
    flow.waitFor(what = "the download sheet to close") { !flow.hasTag("dlarea.sheet") }
    flow.tap("map.list")
    flow.waitForTag("inview.sheet")
    assertFalse("the reopened list still offers Back", flow.hasTag("inview.back"))
  }
}
