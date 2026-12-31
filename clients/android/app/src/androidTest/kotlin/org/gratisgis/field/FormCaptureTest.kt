// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onAllNodesWithText
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put
import org.gratisgis.field.core.engine.CallResult
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.core.testing.Screenshots
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The form screen (`1f`) against the fixture portal, on a richer form
 * than the fixture serves. The form is written into the same Room row
 * a download fills, so everything after that is the shipping path.
 */
@RunWith(AndroidJUnit4::class)
class FormCaptureTest {

  @get:Rule
  val compose = fieldEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private val app get() = ApplicationProvider.getApplicationContext<FieldApplication>()
  private val json = Json { ignoreUnknownKeys = true }

  @After
  fun tearDown() {
    nightMode(false)
    scenario?.close()
    app.useLocationSource(null)
    flow.goOnline()
  }

  /** The activity is not recreated on a light/dark flip (manifest configChanges), so wait for it to see the new mode. */
  private fun waitForNight() {
    compose.waitUntil(20_000) {
      var night = false
      scenario?.onActivity {
        night = (it.resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK) ==
          android.content.res.Configuration.UI_MODE_NIGHT_YES
      }
      night
    }
  }

  private fun nightMode(on: Boolean) {
    val ui = InstrumentationRegistry.getInstrumentation().uiAutomation
    android.os.ParcelFileDescriptor.AutoCloseInputStream(
      ui.executeShellCommand("cmd uimode night ${if (on) "yes" else "no"}"),
    ).use { it.readBytes() }
  }

  private fun waitForTag(tag: String, timeoutMs: Long = 20_000) {
    compose.waitUntil(timeoutMs) { compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isNotEmpty() }
  }

  private fun absent(tag: String) = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isEmpty()

  private fun schema(requiredEngine: Int? = null): String = """
    {"schemaVersion":1,"id":"${FixturePortal.Ids.FORM}","title":"Stream survey",
     ${requiredEngine?.let { "\"requiredEngineVersion\":$it," } ?: ""}
     "questions":[
      {"id":"name","type":"text","label":"Name","required":true},
      {"id":"count","type":"integer","label":"Count"},
      {"id":"doubled","type":"calculated","label":"Doubled",
        "calculate":{"op":"mul","left":{"ref":"count"},"right":{"value":2}}},
      {"id":"kind","type":"select-one","label":"Kind","appearance":"radio",
        "choices":[{"value":"pool","label":"Pool"},{"value":"riffle","label":"Riffle"}]},
      {"id":"pool_depth","type":"number","label":"Pool depth",
        "visibleIf":{"op":"eq","left":{"ref":"kind"},"right":{"value":"pool"}}},
      {"id":"notes","type":"multiline","label":"Notes"},
      {"id":"active","type":"boolean","label":"Active"},
      {"id":"tags","type":"select-many","label":"Tags",
        "choices":[{"value":"a","label":"Alpha"},{"value":"b","label":"Beta"}]},
      {"id":"surveyed","type":"date","label":"Surveyed"},
      {"id":"photo","type":"photo","label":"Photo"},
      {"id":"sig","type":"signature","label":"Signature"},
      {"id":"clip2","type":"route","label":"Route"},
      {"id":"site","type":"group","label":"Site","children":[{"id":"site_note","type":"text","label":"Site note"}]},
      {"id":"visits","type":"group","label":"Visits","repeat":{"min":0},
        "children":[{"id":"v","type":"text","label":"Visit"}]}
     ]}
  """.trimIndent()

  private val flow by lazy { FieldFlow(compose) }

  /**
   * Sign in, take the fixture collection offline, swap in [schemaJson],
   * and place a point on the map: the form opens over it, as it does
   * for a person.
   */
  private fun openForm(schemaJson: String, engineVersion: Int? = null, reinstall: Boolean = true) {
    if (reinstall) FixtureSession.install(signedIn = true)
    flow.useManualLocation()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    if (reinstall) {
      flow.download()
      flow.bindForm(schemaJson, engineVersion)
      flow.goOffline()
      flow.openOnMap()
      flow.placePointAtCrosshair()
      waitForTag(if (engineVersion != null && engineVersion > 1000) "form.drain_only" else "form.submit")
    }
  }

  private fun type(id: String, text: String) {
    compose.onNodeWithTag("form.input.$id").performScrollTo().performTextInput(text)
  }

  private fun choose(id: String, value: String) {
    compose.onNodeWithTag("form.choice.$id.$value").performScrollTo().performClick()
  }

  /** Pick a choice and wait for what it does. Picking is safe to repeat, so a tap the open keyboard or a slow frame swallowed is made again. */
  private fun chooseUntil(id: String, value: String, effect: () -> Boolean) {
    flow.tapUntil("form.choice.$id.$value", "the choice $value to take effect", scroll = true, effect = effect)
  }

  private fun submit() {
    // tap waits for the button to be enabled: it is disabled while the form is busy, and a click on
    // a disabled button is swallowed without a trace.
    flow.tap("form.submit")
  }

  private fun queued() = runBlocking(Dispatchers.IO) { app.db.queue().forCollection(FixturePortal.Ids.COLLECTION) }

  @Test
  fun aRequiredQuestionBlocksSubmitWithItsMessageUntilItIsAnswered() {
    openForm(schema())
    submit()
    waitForTag("form.error.name")
    compose.onNodeWithTag("form.error.name").performScrollTo().assertIsDisplayed()
    assertTrue("nothing may be queued while the form is invalid", queued().isEmpty())

    type("name", "Stream A")
    compose.waitUntil(60_000) { absent("form.error.name") }
    submit()
    compose.waitUntil(60_000) { queued().isNotEmpty() }
    assertEquals(1, queued().size)
  }

  @Test
  fun aChoiceRevealsAndHidesAnotherQuestion() {
    openForm(schema())
    assertTrue(absent("form.q.pool_depth"))
    chooseUntil("kind", "pool") { !absent("form.q.pool_depth") }
    chooseUntil("kind", "riffle") { absent("form.q.pool_depth") }
  }

  @Test
  fun aCalculationUpdatesAsYouType() {
    openForm(schema())
    type("count", "4")
    compose.waitUntil(60_000) {
      compose.onAllNodesWithTag("form.value.doubled").fetchSemanticsNodes().isNotEmpty()
    }
    compose.waitUntil(60_000) {
      runCatching { compose.onNodeWithTag("form.value.doubled").assertTextContains("8", substring = true) }.isSuccess
    }
    type("count", "0")
    // "40" is the box content now; the calculation follows it.
    compose.waitUntil(60_000) {
      runCatching { compose.onNodeWithTag("form.value.doubled").assertTextContains("80", substring = true) }.isSuccess
    }
  }

  @Test
  fun aHiddenAnsweredQuestionIsPrunedAndTheQueuedRecordMatchesTheEngine() {
    openForm(schema())
    type("name", "Stream A")
    chooseUntil("kind", "pool") { !absent("form.input.pool_depth") }
    type("pool_depth", "2.5")
    chooseUntil("kind", "riffle") { absent("form.q.pool_depth") }
    type("count", "3")
    flow.settle()
    submit()
    compose.waitUntil(60_000) { queued().isNotEmpty() }

    val props = json.parseToJsonElement(queued().single().propertiesJson!!).jsonObject
    assertFalse("a hidden answer must not be queued", "pool_depth" in props)

    // What the engine's own pruneHidden returns for the response the
    // form held at submit. Every key in it must be queued unchanged;
    // the queue adds only the server-stamped columns the layer declares.
    val response = buildJsonObject {
      put("name", "Stream A")
      put("kind", "riffle")
      put("pool_depth", 2.5)
      put("count", 3)
      put("doubled", 6)
    }
    val expected = runBlocking {
      val engine = app.engine.await()
      val r = engine.call(
        "form.pruneHidden",
        buildJsonObject {
          put("form", json.parseToJsonElement(schema()).jsonObject)
          put("response", response)
        },
      )
      (r as CallResult.Ok).result.jsonObject
    }
    assertFalse("pool_depth" in expected)
    for ((k, v) in expected) assertEquals("queued value for $k", v, props[k])
    val extra = props.keys - expected.keys
    assertTrue("only stamped columns may be added, saw $extra", extra.all { it.startsWith("submitted") })
  }

  @Test
  fun aRouteQuestionShowsItsOwnControlAndAnUnansweredOneDoesNotBlockSubmit() {
    openForm(schema())
    // Signatures, repeating groups and routes are captured on the phone now.
    compose.onNodeWithTag("form.sign.pad.sig").performScrollTo().assertIsDisplayed()
    compose.onNodeWithTag("form.repeat.visits").performScrollTo().assertIsDisplayed()
    compose.onNodeWithTag("form.shape.draw.clip2").performScrollTo().assertIsDisplayed()
    type("name", "Stream A")
    submit()
    compose.waitUntil(60_000) { queued().isNotEmpty() }
  }

  @Test
  fun aFormNeedingANewerEngineOpensDrainOnly() {
    openForm(schema(requiredEngine = 9999), engineVersion = 9999)
    compose.onNodeWithTag("form.drain_only").assertIsDisplayed()
    assertTrue(absent("form.submit"))
    assertTrue(absent("form.input.name"))
  }

  @Test
  fun aDraftSurvivesTheFormBeingClosedAndTheActivityRecreated() {
    openForm(schema())
    type("name", "Stream A")
    compose.waitUntil(60_000) {
      runBlocking(Dispatchers.IO) { app.db.drafts().forCollection(FixturePortal.Ids.COLLECTION) }
        .any { it.responseJson.contains("Stream A") }
    }
    scenario!!.close()
    // A new activity: the state in memory is gone, Room is not.
    openForm(schema(), reinstall = false)
    // The draft is on the collection's page, with the place it was started at.
    val draft = runBlocking(Dispatchers.IO) { app.db.drafts().forCollection(FixturePortal.Ids.COLLECTION) }.single()
    assertTrue("a draft keeps where it was placed", draft.geometryJson != null)
    waitForTag("collection.draft")
    compose.onNodeWithTag("collection.draft").performScrollTo().performClick()
    // A draft with a place shows its preview first; Continue opens it.
    waitForTag("draft.continue")
    compose.onNodeWithTag("draft.continue").performClick()
    waitForTag("form.input.name")
    compose.onNodeWithTag("form.input.name").assertTextContains("Stream A")
  }

  /** Proof run, not for main: the route of aDraftSurvivesTheFormBeingClosedAndTheActivityRecreated, once, from a fresh install. */
  private fun proofRun() {
    openForm(schema())
    type("name", "Stream A")
    compose.waitUntil(60_000) {
      runBlocking(Dispatchers.IO) { app.db.drafts().forCollection(FixturePortal.Ids.COLLECTION) }
        .any { it.responseJson.contains("Stream A") }
    }
    scenario!!.close()
    openForm(schema(), reinstall = false)
    val drafts = runBlocking(Dispatchers.IO) { app.db.drafts().forCollection(FixturePortal.Ids.COLLECTION) }
    assertEquals("drafts in Room after reopening: ${drafts.joinToString { it.responseJson }}", 1, drafts.size)
    waitForTag("collection.draft")
    compose.onNodeWithTag("collection.draft").performScrollTo().performClick()
    waitForTag("draft.continue")
    compose.onNodeWithTag("draft.continue").performClick()
    waitForTag("form.input.name")
    val inRoom = runBlocking(Dispatchers.IO) { app.db.drafts().forCollection(FixturePortal.Ids.COLLECTION) }.joinToString { it.responseJson }
    try {
      compose.onNodeWithTag("form.input.name").assertTextContains("Stream A")
    } catch (e: AssertionError) {
      throw AssertionError("PROOF: the Name box is empty after Continue; Room held: $inRoom", e)
    }
  }

  @Test
  fun proofDraftRoute01() = proofRun()

  @Test
  fun proofDraftRoute02() = proofRun()

  @Test
  fun proofDraftRoute03() = proofRun()

  @Test
  fun proofDraftRoute04() = proofRun()

  @Test
  fun proofDraftRoute05() = proofRun()

  @Test
  fun proofDraftRoute06() = proofRun()

  @Test
  fun proofDraftRoute07() = proofRun()

  @Test
  fun proofDraftRoute08() = proofRun()

  @Test
  fun proofDraftRoute09() = proofRun()

  @Test
  fun proofDraftRoute10() = proofRun()

  @Test
  fun proofDraftRoute11() = proofRun()

  @Test
  fun proofDraftRoute12() = proofRun()

  @Test
  fun proofDraftRoute13() = proofRun()

  @Test
  fun proofDraftRoute14() = proofRun()

  @Test
  fun proofDraftRoute15() = proofRun()

  @Test
  fun proofDraftRoute16() = proofRun()

  @Test
  fun proofDraftRoute17() = proofRun()

  @Test
  fun proofDraftRoute18() = proofRun()

  @Test
  fun proofDraftRoute19() = proofRun()

  @Test
  fun proofDraftRoute20() = proofRun()

  @Test
  fun proofDraftRoute21() = proofRun()

  @Test
  fun proofDraftRoute22() = proofRun()

  @Test
  fun proofDraftRoute23() = proofRun()

  @Test
  fun proofDraftRoute24() = proofRun()

  @Test
  fun proofDraftRoute25() = proofRun()

  @Test
  fun proofDraftRoute26() = proofRun()

  @Test
  fun proofDraftRoute27() = proofRun()

  @Test
  fun proofDraftRoute28() = proofRun()

  @Test
  fun proofDraftRoute29() = proofRun()

  @Test
  fun proofDraftRoute30() = proofRun()

  @Test
  fun screenshotsInLightAndDark() {
    openForm(schema())
    type("name", "Stream A")
    choose("kind", "pool")
    flow.settle()
    androidx.test.espresso.Espresso.closeSoftKeyboard()
    flow.settle()
    Screenshots.captureScreen("form-light")
    nightMode(true)
    waitForNight()
    flow.settle()
    waitForTag("form.submit")
    Screenshots.captureScreen("form-dark")
  }
}
