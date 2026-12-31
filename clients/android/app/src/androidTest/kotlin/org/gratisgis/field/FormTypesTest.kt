// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertIsEnabled
import androidx.compose.ui.test.assertIsFocused
import androidx.compose.ui.test.assertIsNotEnabled
import androidx.compose.ui.test.assertTextEquals
import androidx.compose.ui.test.getBoundsInRoot
import androidx.compose.ui.unit.dp
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performScrollTo
import androidx.compose.ui.test.performTextInput
import androidx.compose.ui.test.performTouchInput
import androidx.compose.ui.test.swipe
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.gratisgis.field.core.database.BlobStates
import org.gratisgis.field.core.database.FormEntity
import org.gratisgis.field.core.location.ManualLocationSource
import org.gratisgis.field.core.testing.FixturePortal
import org.gratisgis.field.core.testing.Screenshots
import org.gratisgis.field.feature.camera.MediaSaver
import org.gratisgis.field.feature.camera.PhotoTarget
import org.gratisgis.field.feature.sync.PickListRefs
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/**
 * The question types F2 added, each on the screen a person fills in,
 * against the fixture portal: repeating groups, signature, location,
 * barcode, pick lists, audio and file attachments, form mode (pages)
 * and the form change warning. The form is written into the Room row a
 * download fills, so everything after that is the shipping path.
 */
@RunWith(AndroidJUnit4::class)
class FormTypesTest {

  @get:Rule
  val compose = fieldEmptyComposeRule()

  private var scenario: ActivityScenario<MainActivity>? = null
  private var location: ManualLocationSource? = null
  private val flow by lazy { FieldFlow(compose) }
  private val app get() = flow.app
  private val json = Json { ignoreUnknownKeys = true }
  private val collectionId get() = flow.ids.COLLECTION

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

  private fun schema(vararg questions: String, title: String = "Site visit"): String = """
    {"schemaVersion":1,"id":"${FixturePortal.Ids.FORM}","title":"$title",
     "questions":[${questions.joinToString(",")}]}
  """.trimIndent()

  private val name = """{"id":"name","type":"text","label":"Name"}"""
  private val visits = """{"id":"visits","type":"group","label":"Visits","repeat":{"min":0,"max":3},
    "children":[{"id":"v","type":"text","label":"Visit","required":true}]}"""
  private val signature = """{"id":"sig","type":"signature","label":"Signature"}"""
  private val where = """{"id":"where","type":"geopoint","label":"Where"}"""
  private val tag = """{"id":"tag","type":"barcode","label":"Asset tag"}"""
  private val soil = """{"id":"soil","type":"select-one","label":"Soil","pickListId":"pl1","choices":[]}"""
  private val soilRequired = """{"id":"soil","type":"select-one","label":"Soil","required":true,"pickListId":"pl1","choices":[]}"""
  private val clip = """{"id":"clip","type":"audio","label":"Clip"}"""
  private val doc = """{"id":"doc","type":"file","label":"Document"}"""
  private val film = """{"id":"film","type":"video","label":"Video"}"""

  /** Signed in, the collection on the device with [formJson] bound, offline, a point placed: the form is open. */
  private fun openForm(formJson: String, withPickList: Boolean = false) {
    FixtureSession.install(signedIn = true)
    location = flow.useManualLocation()
    scenario = ActivityScenario.launch(MainActivity::class.java)
    flow.openCollectionPage()
    flow.download()
    flow.bindForm(formJson)
    if (withPickList) {
      runBlocking(Dispatchers.IO) {
        app.db.forms().upsert(
          FormEntity(
            PickListRefs.key(app.accountScope()!!, "pl1"),
            """{"version":3,"entries":[{"code":"clay","label":"Clay"},{"code":"sand","label":"Sand"}]}""",
            null,
            java.time.Instant.now().toString(),
          ),
        )
      }
    }
    flow.goOffline()
    flow.openOnMap()
    flow.placePointAtCrosshair()
    flow.waitForTag("screen.form")
    flow.waitFor(what = "the form to load") { flow.hasTag("form.submit") || flow.hasTag("form.page.next") }
  }

  /** Scroll to the node when the form scrolls; a short form has nothing to scroll and the node is already there. */
  private fun node(tag: String) = compose.onNodeWithTag(tag).also { runCatching { it.performScrollTo() } }

  private fun type(tag: String, text: String) {
    node(tag).performTextInput(text)
  }

  private fun click(tag: String) {
    node(tag).performClick()
  }

  /**
   * Add a repeat entry with one tap. Adding is not safe to repeat, so there is no retry here: the
   * button is scrolled into view first (the open keyboard shrinks the form's visible column), a
   * failed scroll is an error, and the wait for the new entry is the test's own, 60 s.
   */
  private fun addEntry() {
    flow.waitFor(what = "the Add button") { flow.isEnabledNow("form.repeat.add.visits") }
    compose.onNodeWithTag("form.repeat.add.visits").performScrollTo().performClick()
    flow.settle()
  }

  private fun submit() {
    node("form.submit")
    flow.tap("form.submit")
  }

  private fun queued() = runBlocking(Dispatchers.IO) { app.db.queue().forCollection(collectionId) }
  private fun drafts() = runBlocking(Dispatchers.IO) { app.db.drafts().forCollection(collectionId) }
  private fun blobs() = runBlocking(Dispatchers.IO) { app.db.blobs().all() }
  private fun absent(tag: String) = compose.onAllNodesWithTag(tag).fetchSemanticsNodes().isEmpty()

  private fun properties(): JsonObject {
    flow.waitFor(what = "the record to be queued") { queued().isNotEmpty() }
    return json.parseToJsonElement(queued().single().propertiesJson!!).jsonObject
  }

  // --- repeating groups ---

  @Test
  fun aRepeatingGroupGainsAnswersAndLosesEntriesAndSavesWhatIsLeft() {
    openForm(schema(name, visits))
    flow.waitForTag("form.repeat.visits")
    addEntry()
    flow.waitForTag("form.input.visits[0].v")
    type("form.input.visits[0].v", "first")
    addEntry()
    flow.waitForTag("form.input.visits[1].v")
    type("form.input.visits[1].v", "second")
    flow.waitFor(what = "two entries counted") {
      runCatching { compose.onNodeWithTag("form.repeat.count.visits").assertTextEquals("2") }.isSuccess
    }
    androidx.test.espresso.Espresso.closeSoftKeyboard()
    flow.settle()
    Screenshots.captureScreen("form-repeat-two-entries")

    click("form.repeat.remove.visits.0")
    // Removing an entry asks first; Keep leaves both, Remove drops the first.
    flow.waitForTag("form.repeat.remove.keep.visits.0")
    click("form.repeat.remove.keep.visits.0")
    flow.waitFor(what = "the dialog to close") { absent("form.repeat.remove.keep.visits.0") }
    assertTrue(!absent("form.input.visits[1].v"))
    click("form.repeat.remove.visits.0")
    flow.waitForTag("form.repeat.remove.confirm.visits.0")
    click("form.repeat.remove.confirm.visits.0")
    flow.waitFor(what = "the first entry to go") { absent("form.input.visits[1].v") }
    // The second entry moved up and its text with it.
    flow.waitFor(what = "the text to follow") { draftHas("second") && !draftHas("first") }
    submit()
    val props = properties()
    val entries = props["visits"]!!.jsonArray
    assertEquals(1, entries.size)
    assertEquals("second", entries[0].jsonObject["v"]!!.jsonPrimitive.content)
  }

  @Test
  fun aLongChoiceListOpensAsASheetWithSearch() {
    val species = (1..9).joinToString(",") { """{"value":"s$it","label":"Species $it"}""" }
    openForm(schema("""{"id":"sp","type":"select-one","label":"Species","appearance":"dropdown","choices":[$species]}"""))
    click("form.dropdown.sp")
    flow.waitForTag("form.picker.search.sp")
    // Search narrows the list, and a row is a 52dp target.
    node("form.picker.search.sp").performTextInput("Species 7")
    flow.waitFor(what = "the list to narrow") { absent("form.choice.sp.s1") && !absent("form.choice.sp.s7") }
    val row = compose.onNodeWithTag("form.choice.sp.s7").getBoundsInRoot()
    assertTrue("rows are at least 52dp tall, was ${row.bottom - row.top}", row.bottom - row.top >= 52.dp)
    click("form.choice.sp.s7")
    flow.waitFor(what = "the sheet to close") { absent("form.picker.search.sp") }
    flow.waitFor(what = "the answer to be kept") { draftHas("s7") }
    submit()
    assertEquals("s7", properties()["sp"]!!.jsonPrimitive.content)
  }

  @Test
  fun aThousandChoicesStayQuickAndSearchable() {
    val places = (1..1000).joinToString(",") { """{"value":"p$it","label":"Place $it"}""" }
    openForm(schema("""{"id":"pl","type":"select-one","label":"Place","appearance":"dropdown","choices":[$places]}"""))
    click("form.dropdown.pl")
    flow.waitForTag("form.picker.search.pl")
    // Only the rows on screen are built, so a row far down the list is not there yet.
    flow.waitForTag("form.choice.pl.p1")
    assertTrue("rows far down are not built", absent("form.choice.pl.p900"))
    node("form.picker.search.pl").performTextInput("Place 777")
    flow.waitFor(what = "the list to narrow") { !absent("form.choice.pl.p777") && absent("form.choice.pl.p1") }
    click("form.choice.pl.p777")
    flow.waitFor(what = "the answer to be kept") { draftHas("p777") }
  }

  @Test
  fun aRepeatedChoiceValueDoesNotBreakTheChoiceSheet() {
    val dup = """{"value":"x","label":"First"},{"value":"x","label":"Second"},""" +
      (1..7).joinToString(",") { """{"value":"c$it","label":"Choice $it"}""" }
    openForm(schema("""{"id":"d","type":"select-one","label":"Pick","appearance":"dropdown","choices":[$dup]}"""))
    click("form.dropdown.d")
    flow.waitForTag("form.picker.search.d")
    flow.waitFor(what = "both rows with the repeated value") {
      compose.onAllNodesWithTag("form.choice.d.x").fetchSemanticsNodes().size == 2
    }
    click("form.choice.d.c3")
    flow.waitFor(what = "the answer to be kept") { draftHas("c3") }
  }

  private val ranking = """{"id":"rank","type":"ranking","label":"Rank","choices":[
    {"value":"a","label":"Alpha"},{"value":"b","label":"Beta"},{"value":"c","label":"Gamma"}]}"""

  @Test
  fun aRankingIsOrderedWithTheArrowsAndStoredBestFirst() {
    openForm(schema(ranking))
    flow.waitForTag("form.rank.empty.rank")
    click("form.rank.add.rank.c")
    click("form.rank.add.rank.a")
    click("form.rank.add.rank.b")
    // c, a, b: Beta moves up one place, Alpha is taken out and put back at the end.
    click("form.rank.up.rank.b")
    click("form.rank.remove.rank.a")
    click("form.rank.add.rank.a")
    flow.waitFor(what = "the order to be stored") { draftHas("\"c\",\"b\",\"a\"") }
    submit()
    assertEquals(listOf("c", "b", "a"), properties()["rank"]!!.jsonArray.map { it.jsonPrimitive.content })
  }

  @Test
  fun aRankingStopsAddingAtItsMaximum() {
    openForm(schema("""{"id":"rank","type":"ranking","label":"Rank","maxRanked":2,"choices":[
      {"value":"a","label":"Alpha"},{"value":"b","label":"Beta"},{"value":"c","label":"Gamma"}]}"""))
    click("form.rank.add.rank.a")
    click("form.rank.add.rank.b")
    flow.waitFor(what = "the last choice to be turned off") { !flow.isEnabledNow("form.rank.add.rank.c") }
    click("form.rank.remove.rank.a")
    flow.waitFor(what = "the last choice to be turned on again") { flow.isEnabledNow("form.rank.add.rank.c") }
  }

  private val imageChoice = """{"id":"tree","type":"image-choice","label":"Tree","choices":[
    {"value":"oak","label":"Same","imageUrl":"https://pictures.invalid/oak.jpg"},
    {"value":"elm","label":"Same","imageUrl":"https://pictures.invalid/elm.jpg"}]}"""

  @Test
  fun anImageChoiceIsAnsweredByItsTileEvenWithNoPictureAndTheSameTileAgainClearsIt() {
    openForm(schema(imageChoice))
    // No connection to the picture host: each tile says so and can still be chosen.
    // A tile is one selectable element, so the line inside it is only in the unmerged tree.
    flow.waitFor(what = "the tile to say its picture is not available") {
      compose.onAllNodesWithTag("form.image.picture.tree.oak.missing", useUnmergedTree = true).fetchSemanticsNodes().isNotEmpty()
    }
    click("form.image.tile.tree.elm")
    flow.waitFor(what = "the choice to be stored") { draftHas("\"elm\"") }
    click("form.image.tile.tree.oak")
    flow.waitFor(what = "the other tile to replace it") { draftHas("\"oak\"") && !draftHas("\"elm\"") }
    click("form.image.tile.tree.oak")
    flow.waitFor(what = "the answer to be cleared") { !draftHas("\"oak\"") }
  }

  @Test
  fun aMultipleImageChoiceStoresValuesInOrderAndShowsOneTheAuthorRemoved() {
    openForm(
      schema(
        """{"id":"trees","type":"image-choice","label":"Trees","multi":true,"choices":[
          {"value":"oak","label":"Oak","imageUrl":"https://pictures.invalid/oak.jpg"},
          {"value":"elm","label":"Elm","imageUrl":"https://pictures.invalid/elm.jpg"}]}""",
      ),
    )
    click("form.image.tile.trees.elm")
    click("form.image.tile.trees.oak")
    flow.waitFor(what = "both values in the order they were picked") { draftHas("\"elm\",\"oak\"") }
    submit()
    assertEquals(listOf("elm", "oak"), properties()["trees"]!!.jsonArray.map { it.jsonPrimitive.content })
  }

  private val grid = """{"id":"grid","type":"matrix-single","label":"Grid","rows":[{"id":"pump","label":"Pump"},{"id":"valve","label":"Valve"}],
    "columns":[{"value":"ok","label":"Working"},{"value":"bad","label":"Broken"}]}"""

  @Test
  fun aSingleChoiceGridStoresOneValuePerRowAndClearTakesARowOut() {
    openForm(schema(grid))
    click("form.matrix.cell.grid.pump.ok")
    click("form.matrix.cell.grid.valve.bad")
    click("form.matrix.cell.grid.pump.bad")
    flow.waitFor(what = "both rows to be stored") { draftHas("\"pump\":\"bad\"") && draftHas("\"valve\":\"bad\"") }
    click("form.matrix.clear.grid.valve")
    flow.waitFor(what = "the valve row to be taken out") { draftHas("\"pump\":\"bad\"") && !draftHas("\"valve\"") }
    submit()
    assertEquals("bad", properties()["grid"]!!.jsonObject["pump"]!!.jsonPrimitive.content)
    assertEquals(setOf("pump"), properties()["grid"]!!.jsonObject.keys)
  }

  @Test
  fun aRatingGridStoresAWholeNumberPerRow() {
    openForm(schema("""{"id":"rate","type":"matrix-rating","label":"Rate","max":4,"rows":[{"id":"staff","label":"Staff"},{"id":"site","label":"Site"}]}"""))
    click("form.matrix.star.rate.staff.3")
    click("form.matrix.star.rate.site.1")
    click("form.matrix.star.rate.staff.4")
    flow.waitFor(what = "the ratings to be stored") { draftHas("\"staff\":4") && draftHas("\"site\":1") }
    submit()
    assertEquals(4, properties()["rate"]!!.jsonObject["staff"]!!.jsonPrimitive.content.toDouble().toInt())
  }

  @Test
  fun clearingTheLastRowOfAGridLeavesAnEmptyObjectLikeTheWeb() {
    openForm(schema(grid))
    click("form.matrix.cell.grid.pump.ok")
    flow.waitFor(what = "the row to be stored") { draftHas("\"pump\":\"ok\"") }
    click("form.matrix.clear.grid.pump")
    flow.waitFor(what = "an empty object to be stored") { draftHas("\"grid\":{}") }
  }

  @Test
  fun everyRowIsMarkedWhileItIsStillToAnswerAfterASendIsTried() {
    openForm(schema("""{"id":"grid","type":"matrix-single","label":"Grid","required":true,"perRowRequired":true,
      "rows":[{"id":"pump","label":"Pump"},{"id":"valve","label":"Valve"}],"columns":[{"value":"ok","label":"Working"}]}"""))
    click("form.matrix.cell.grid.pump.ok")
    submit()
    flow.waitForTag("form.matrix.missing.grid.valve")
    assertTrue(absent("form.matrix.missing.grid.pump"))
  }

  @Test
  fun aSeveralChoiceGridKeepsTheOrderChosenAndStopsAtItsMaximum() {
    openForm(
      schema(
        """{"id":"tools","type":"matrix-multi","label":"Tools","perRowMaxSelected":2,"rows":[{"id":"crew","label":"Crew"}],
          "columns":[{"value":"s","label":"Shovel"},{"value":"p","label":"Pick"},{"value":"r","label":"Rake"}]}""",
      ),
    )
    click("form.matrix.cell.tools.crew.p")
    click("form.matrix.cell.tools.crew.s")
    flow.waitFor(what = "both choices in the order picked") { draftHas("\"crew\":[\"p\",\"s\"]") }
    flow.waitFor(what = "the third choice to be turned off") { !flow.isEnabledNow("form.matrix.cell.tools.crew.r") }
    click("form.matrix.cell.tools.crew.p")
    flow.waitFor(what = "the third choice to be turned on again") { flow.isEnabledNow("form.matrix.cell.tools.crew.r") }
    click("form.matrix.cell.tools.crew.s")
    flow.waitFor(what = "an empty object once the row has none left") { draftHas("\"tools\":{}") }
  }

  @Test
  fun aDropdownGridStoresACellPerColumnAndAGridInARepeatKeepsEachEntrysOwn() {
    openForm(
      schema(
        """{"id":"visits","type":"group","label":"Visits","repeat":{"min":0},"children":[
          {"id":"state","type":"matrix-dropdown","label":"State","rows":[{"id":"pump","label":"Pump"}],
           "columns":[{"value":"now","label":"Now","choices":[{"value":"g","label":"Good"},{"value":"b","label":"Broken"}]}]}]}""",
      ),
    )
    addEntry()
    flow.waitForTag("form.input.visits[0].state")
    click("form.matrix.drop.visits[0].state.pump.now")
    click("form.matrix.drop.item.visits[0].state.pump.now.g")
    addEntry()
    flow.waitForTag("form.input.visits[1].state")
    click("form.matrix.drop.visits[1].state.pump.now")
    click("form.matrix.drop.item.visits[1].state.pump.now.b")
    flow.waitFor(what = "each entry to keep its own cell") { draftHas("\"now\":\"g\"") && draftHas("\"now\":\"b\"") }
    submit()
    val entries = properties()["visits"]!!.jsonArray
    assertEquals("g", entries[0].jsonObject["state"]!!.jsonObject["pump"]!!.jsonObject["now"]!!.jsonPrimitive.content)
    assertEquals("b", entries[1].jsonObject["state"]!!.jsonObject["pump"]!!.jsonObject["now"]!!.jsonPrimitive.content)
  }

  @Test
  fun aHotspotWithNoPictureSaysItNeedsOneAndTheFormStillSavesItsOtherAnswers() {
    openForm(
      schema(
        """{"id":"spot","type":"image-hotspot","label":"Spot","imageUrl":"https://pictures.invalid/plan.png","maxPoints":2}""",
        """{"id":"note","type":"text","label":"Note"}""",
      ),
    )
    // No connection to the picture host: no placing, and a line says why.
    flow.waitForTag("form.hotspot.missing.spot")
    flow.waitForTag("form.input.note")
    type("form.input.note", "kept")
    flow.waitFor(what = "the other answer to be saved in the draft") { draftHas("kept") }
  }

  @Test
  fun aSmallIntegerRangeHasPlusAndMinusButtons() {
    openForm(schema("""{"id":"n","type":"integer","label":"Count","min":0,"max":5}"""))
    flow.waitForTag("form.stepper.inc.n")
    val plus = compose.onNodeWithTag("form.stepper.inc.n").getBoundsInRoot()
    assertTrue("plus is at least 56dp wide, was ${plus.right - plus.left}", plus.right - plus.left >= 56.dp)
    // From empty, plus starts at the minimum; then it counts up and stops at the maximum.
    click("form.stepper.inc.n")
    click("form.stepper.inc.n")
    click("form.stepper.inc.n")
    flow.waitFor(what = "the count to be 2") { draftHas("2") }
    repeat(6) { click("form.stepper.inc.n") }
    click("form.stepper.dec.n")
    submit()
    assertEquals(4, properties()["n"]!!.jsonPrimitive.content.toDouble().toInt())
  }

  @Test
  fun aDateButtonIsAtLeast56dpTall() {
    openForm(schema("""{"id":"d","type":"date","label":"Visited"}"""))
    flow.waitForTag("form.date.d")
    val b = compose.onNodeWithTag("form.date.d").getBoundsInRoot()
    assertTrue("date button is at least 56dp tall, was ${b.bottom - b.top}", b.bottom - b.top >= 56.dp)
  }

  @Test
  fun aTextQuestionShowsItsLabelAboveTheBox() {
    openForm(schema("""{"id":"t","type":"text","label":"Site name"}"""))
    flow.waitForTag("form.input.t")
    val label = compose.onNodeWithText("Site name").getBoundsInRoot()
    val box = compose.onNodeWithTag("form.input.t").getBoundsInRoot()
    assertTrue("label ends above the box (${label.bottom} vs ${box.top})", label.bottom <= box.top + 1.dp)
  }

  @Test
  fun aRequiredAnswerInsideAnEntryBlocksSubmitWithItsOwnMessage() {
    openForm(schema(visits))
    addEntry()
    flow.waitForTag("form.input.visits[0].v")
    submit()
    flow.waitForTag("form.error.visits[0].v")
    assertTrue(queued().isEmpty())
    type("form.input.visits[0].v", "ok")
    flow.waitFor(what = "the message to clear") { absent("form.error.visits[0].v") }
    submit()
    assertEquals(1, properties()["visits"]!!.jsonArray.size)
  }

  @Test
  fun theAddButtonGoesAtTheDeclaredMaximum() {
    openForm(schema(visits))
    repeat(3) { i ->
      click("form.repeat.add.visits")
      flow.waitForTag("form.input.visits[$i].v")
    }
    flow.waitFor(what = "the add button to go") { absent("form.repeat.add.visits") }
  }

  // --- signature ---

  @Test
  fun aRequiredQuestionWhoseListIsMissingKeepsTheRecordAsADraftWithItsFileAndSaysSo() {
    openForm(schema(soilRequired, signature))
    flow.waitForTag("form.sign.pad.sig")
    drawOnPad()
    click("form.sign.save.sig")
    flow.waitForTag("form.sign.saved.sig")
    submit()
    flow.waitForTag("form.message")
    assertTrue("nothing was sent", queued().isEmpty())
    flow.waitFor(what = "the draft to be kept") { drafts().isNotEmpty() }
    val file = blobs().single()
    assertEquals(BlobStates.HELD, file.state)
    assertTrue("the draft still names the signature", draftHas(file.id))
  }

  @Test
  fun aRequiredListThatArrivesAtSubmitGivesTheQuestionItsChoicesAndTheRecordGoesOnceAnswered() {
    openForm(schema(soilRequired, signature))
    flow.waitForTag("form.sign.pad.sig")
    drawOnPad()
    click("form.sign.save.sig")
    flow.waitForTag("form.sign.saved.sig")
    val file = blobs().single()
    // The signal comes back and the portal has the list: Submit asks for it and the form reloads from its draft.
    FixtureSession.portal.pickLists["pl1"] = """{"version":3,"entries":[{"code":"clay","label":"Clay"},{"code":"sand","label":"Sand"}]}"""
    flow.goOnline()
    submit()
    flow.waitForTag("form.choice.soil.clay")
    assertTrue("nothing was sent yet", queued().isEmpty())
    assertTrue("the draft still names the signature", draftHas(file.id))
    assertEquals(BlobStates.HELD, blobs().single { it.id == file.id }.state)
    flow.waitForTag("form.sign.saved.sig")
    click("form.choice.soil.sand")
    submit()
    assertEquals("sand", properties()["soil"]!!.jsonPrimitive.content)
    assertEquals("one record", 1, queued().size)
  }

  @Test
  fun aSignatureIsDrawnSavedAsAPngAndSentWithTheRecord() {
    openForm(schema(name, signature))
    flow.waitForTag("form.sign.pad.sig")
    drawOnPad()
    click("form.sign.save.sig")
    flow.waitForTag("form.sign.saved.sig")
    val saved = blobs().single()
    assertEquals("image/png", saved.mimeType)
    assertEquals("sig", saved.fieldKey)
    assertEquals(BlobStates.HELD, saved.state)
    assertTrue("the PNG has bytes", java.io.File(saved.filePath).length() > 100)
    Screenshots.captureScreen("form-signature-saved")

    // Clear throws it away, file and row; drawing again makes a new one.
    click("form.sign.redo.sig")
    flow.waitForTag("form.sign.clear.keep.sig")
    click("form.sign.clear.keep.sig")
    flow.waitFor(what = "the dialog to close") { absent("form.sign.clear.keep.sig") }
    assertEquals(1, blobs().size)
    click("form.sign.redo.sig")
    flow.waitForTag("form.sign.clear.confirm.sig")
    click("form.sign.clear.confirm.sig")
    flow.waitFor(what = "the signature to go") { blobs().isEmpty() }
    flow.waitForTag("form.sign.pad.sig")
    drawOnPad()
    click("form.sign.save.sig")
    flow.waitForTag("form.sign.saved.sig")

    submit()
    flow.waitFor(what = "the record to be queued") { queued().isNotEmpty() }
    // Released for upload in the same step that queued the record, and not a column.
    assertFalse(BlobStates.HELD == blobs().single().state)
    assertFalse("sig" in properties())
  }

  private fun drawOnPad() {
    node("form.sign.pad.sig").performTouchInput {
      swipe(Offset(20f, 40f), Offset(width - 20f, height - 40f), 400)
    }
    flow.settle()
  }

  // --- location ---

  @Test
  fun aLocationIsTypedOrTakenFromTheReceiver() {
    openForm(schema(where))
    flow.waitForTag("form.geo.use.where")
    // No fix yet: it says so instead of guessing.
    click("form.geo.use.where")
    flow.waitForTag("form.geo.nofix.where")

    location!!.emit(38.4496, -78.8689)
    click("form.geo.use.where")
    flow.waitFor(what = "the warning to go") { absent("form.geo.nofix.where") }
    flow.waitFor(what = "the answer to be saved") { draftHas("38.4496") }
    submit()
    val where = properties()["where"]!!.jsonObject
    assertEquals(38.4496, where["lat"]!!.jsonPrimitive.content.toDouble(), 1e-9)
    assertEquals(-78.8689, where["lng"]!!.jsonPrimitive.content.toDouble(), 1e-9)
  }

  @Test
  fun aLocationOutOfRangeIsRefusedByTheEngine() {
    openForm(schema(where))
    type("form.geo.lat.where", "95")
    type("form.geo.lng.where", "10")
    submit()
    flow.waitForTag("form.error.where")
    assertTrue(queued().isEmpty())
  }

  // --- barcode ---

  @Test
  fun aBarcodeCanBeTypedAndTheScannerOpensAndCancels() {
    openForm(schema(tag))
    click("form.barcode.scan.tag")
    flow.waitForTag("screen.barcode")
    Screenshots.captureScreen("form-barcode-scanner")
    flow.tap("barcode.cancel")
    flow.waitForTag("form.barcode.text.tag")
    type("form.barcode.text.tag", "ASSET-4471")
    submit()
    assertEquals("ASSET-4471", properties()["tag"]!!.jsonPrimitive.content)
  }

  // --- pick lists ---

  @Test
  fun aPickListQuestionOffersTheDownloadedChoices() {
    openForm(schema(soil), withPickList = true)
    flow.waitForTag("form.choice.soil.clay")
    flow.waitForTag("form.choice.soil.sand")
    click("form.choice.soil.sand")
    submit()
    assertEquals("sand", properties()["soil"]!!.jsonPrimitive.content)
  }

  @Test
  fun aPickListNotOnTheDeviceStaysAWebRow() {
    openForm(schema(soil), withPickList = false)
    flow.waitForTag("form.web.soil")
  }

  // --- audio and file ---

  @Test
  fun anAudioClipAndAFileAreListedRemovedAndReleasedWithTheRecord() {
    openForm(schema(name, clip, doc))
    // The draft exists once there is an answer to keep.
    type("form.input.name", "Mill Creek")
    flow.waitFor(what = "the draft to be saved") { draftHas("Mill Creek") }
    val clipId = addBlob("clip", "m4a", "audio/mp4", "clip.m4a")
    val docId = addBlob("doc", "pdf", "application/pdf", "notes.pdf")
    flow.waitForTag("form.blob.clip.$clipId")
    flow.waitForTag("form.blob.doc.$docId")
    Screenshots.captureScreen("form-audio-and-file")

    node("form.blob.clip.$clipId").assertIsDisplayed()
    flow.waitFor(what = "the answer to name both") { draftHas(clipId) && draftHas(docId) }

    submit()
    flow.waitFor(what = "the record to be queued") { queued().isNotEmpty() }
    val props = properties()
    assertFalse("a file is an attachment, not a column", "clip" in props || "doc" in props)
    assertTrue(blobs().none { it.state == BlobStates.HELD })
    assertEquals(2, blobs().size)
  }

  @Test
  fun anAudioQuestionWithAMaxCountOfOneIsFullOnceItHoldsAClipAndEmptyAgainWhenItIsRemoved() {
    openForm(schema(name, """{"id":"clip","type":"audio","label":"Clip","maxCount":1}"""))
    type("form.input.name", "Mill Creek")
    flow.waitFor(what = "the draft to be saved") { draftHas("Mill Creek") }
    node("form.blob.add.clip").performScrollTo().assertIsEnabled()
    val clipId = addBlob("clip", "m4a", "audio/mp4", "clip.m4a")
    flow.waitForTag("form.blob.clip.$clipId")
    // The author asked for one: a second recording would be refused when the record is sent.
    node("form.blob.add.clip").assertIsNotEnabled()
    flow.tap("form.blob.remove.clip.$clipId")
    flow.tap("form.blob.discard.confirm.clip")
    flow.waitFor(what = "the add button to come back") { runCatching { node("form.blob.add.clip").assertIsEnabled() }.isSuccess }
  }

  @Test
  fun aQuestionTakesTheFocusBackWhenTheScreenItOpenedCloses() {
    openForm(schema(name, film))
    flow.tapUntil("form.blob.add.film", "the video screen to open", scroll = true) { flow.hasTag("screen.video") }
    flow.tap("video.done")
    flow.waitFor(what = "the question to hold the focus again") {
      runCatching { compose.onNodeWithTag("form.q.film").assertIsFocused() }.isSuccess
    }
  }

  @Test
  fun aVideoClipIsListedAndSentAsAnAttachmentAndItsQuestionOpensTheRecorder() {
    openForm(schema(name, film))
    type("form.input.name", "Mill Creek")
    flow.waitFor(what = "the draft to be saved") { draftHas("Mill Creek") }
    flow.tapUntil("form.blob.add.film", "the video screen to open", scroll = true) { flow.hasTag("screen.video") }
    // The clip a recording leaves, as it is stored: an MP4 named .mp4.
    val clipId = addBlob("film", "mp4", "video/mp4", "video-20261226-120000-ab12.mp4")
    flow.waitFor(what = "the clip to be listed") { flow.hasTag("video.clip.0") }
    // Delete asks first: keeping it leaves the clip, confirming removes it from the question.
    flow.tap("video.delete.0")
    flow.waitForTag("video.delete.yes")
    flow.tap("video.delete.no")
    flow.waitFor(what = "the clip to stay") { flow.hasTag("video.clip.0") }
    flow.tap("video.done")
    flow.waitForTag("form.blob.film.$clipId")
    flow.waitFor(what = "the answer to name the clip") { draftHas(clipId) }
    submit()
    flow.waitFor(what = "the record to be queued") { queued().isNotEmpty() }
    assertFalse("a file is an attachment, not a column", "film" in properties())
    val row = blobs().single { it.fieldKey == "film" }
    assertEquals("video/mp4", row.mimeType)
    assertTrue(row.fileName.endsWith(".mp4"))
    assertTrue(blobs().none { it.state == BlobStates.HELD })
  }

  /** A stored file for [question] of the feature being filled in, as the recorder or picker leaves one. */
  private fun addBlob(question: String, ext: String, mime: String, fileName: String): String = runBlocking(Dispatchers.IO) {
    val layer = app.db.layers().forCollection(collectionId).first { it.layerKey == "points" }
    // The draft this form is writing: the one holding what was typed. A form torn down at the end of the test before
    // can still write its draft after the tables were cleared, and the collection id is the fixture's every time.
    val draft = drafts().single { it.responseJson.contains("Mill Creek") }
    val target = PhotoTarget(collectionId, layer.dataLayerId, layer.layerKey, draft.id, question)
    val row = MediaSaver(app.blobStore).saveBytes(target, app.accountScope()!!, ByteArray(2048) { it.toByte() }, ext, mime, fileName)
    app.photoResults.add(question, row.id)
    row.id
  }

  @Test
  fun aClipIsKeptWhenDoneIsTappedWhileStillRecording() {
    val ui = InstrumentationRegistry.getInstrumentation()
    ui.uiAutomation.grantRuntimePermission(ui.targetContext.packageName, android.Manifest.permission.RECORD_AUDIO)
    openForm(schema(name, clip))
    type("form.input.name", "Mill Creek")
    flow.waitFor(what = "the draft to be saved") { draftHas("Mill Creek") }
    flow.tapUntil("form.blob.add.clip", "the recorder to open", scroll = true) { flow.hasTag("audio.toggle") }
    flow.tap("audio.toggle")
    flow.waitForTag("audio.status")
    Thread.sleep(1500)
    // Done while the recorder is still running: the clip must not be lost with the screen.
    flow.tap("audio.done")
    flow.waitFor(what = "the clip to be kept") { blobs().any { it.fieldKey == "clip" } }
    val row = blobs().single { it.fieldKey == "clip" }
    assertTrue("the recording is on disk", java.io.File(row.filePath).length() > 0)
    flow.waitFor(what = "the answer to name the clip") { draftHas(row.id) }
  }

  // --- form mode (pages) ---

  private val pagedForm = schema(
    """{"id":"a","type":"text","label":"Stream name"}""",
    """{"id":"p2","type":"page","label":"Habitat"}""",
    """{"id":"b","type":"text","label":"Habitat note","required":true}""",
    """{"id":"p3","type":"page","label":"Finish"}""",
    """{"id":"c","type":"text","label":"Closing note"}""",
  )

  @Test
  fun aFormWithPageBreaksIsFilledOnePageAtATime() {
    openForm(pagedForm)
    flow.waitForTag("form.page.status")
    assertTrue(absent("form.input.b"))
    assertTrue("Submit waits for the last page", absent("form.submit"))
    androidx.test.espresso.Espresso.closeSoftKeyboard()
    flow.settle()
    Screenshots.captureScreen("form-mode-page-1")
    type("form.input.a", "Mill Creek")
    flow.tap("form.page.next")
    flow.waitForTag("form.input.b")
    assertTrue(absent("form.input.a"))
    Screenshots.captureScreen("form-mode-page-2")
    // Back and Next share one row, and Next takes the rest of the width at a glove-sized height
    // (it used to be squeezed into a tall narrow pill by a third button).
    val next = compose.onNodeWithTag("form.page.next").getBoundsInRoot()
    val nextWidth = next.right - next.left
    val nextHeight = next.bottom - next.top
    assertTrue("Next is wide, was $nextWidth", nextWidth >= 150.dp)
    assertTrue("Next is at least 56dp tall, was $nextHeight", nextHeight >= 56.dp)
    assertTrue("Next is not taller than wide", nextHeight < nextWidth)
    // Back keeps what was typed.
    flow.tap("form.page.back")
    flow.waitForTag("form.input.a")
    flow.tap("form.page.next")
    flow.tap("form.page.next")
    flow.waitForTag("form.input.c")
    flow.waitForTag("form.submit")
    Screenshots.captureScreen("form-mode-page-3")

    // The required answer is on page 2: submit sends the person there with the message.
    submit()
    flow.waitForTag("form.error.b")
    assertTrue(queued().isEmpty())
    type("form.input.b", "gravel")
    flow.waitFor(what = "the message to clear") { absent("form.error.b") }
    flow.tap("form.page.next")
    flow.waitForTag("form.submit")
    submit()
    val props = properties()
    assertEquals("Mill Creek", props["a"]!!.jsonPrimitive.content)
    assertEquals("gravel", props["b"]!!.jsonPrimitive.content)
  }

  /** True while the on-screen keyboard is shown over the app. */
  private fun keyboardUp(): Boolean {
    var up = false
    scenario!!.onActivity { a ->
      up = androidx.core.view.ViewCompat.getRootWindowInsets(a.window.decorView)
        ?.isVisible(androidx.core.view.WindowInsetsCompat.Type.ime()) == true
    }
    return up
  }

  @Test
  fun aQuestionOnPageTwoStaysInViewWhileTheKeyboardIsUp() = pageTwoStaysInViewWithTheKeyboardUp()

  @Test
  fun aQuestionOnPageTwoStaysInViewWithTheLargestFontAndTheKeyboardUp() {
    val shell = { cmd: String ->
      InstrumentationRegistry.getInstrumentation().uiAutomation.executeShellCommand(cmd).close()
      Thread.sleep(500)
    }
    shell("settings put system font_scale 2.0")
    try {
      pageTwoStaysInViewWithTheKeyboardUp()
    } finally {
      shell("settings put system font_scale 1.0")
    }
  }

  /** A small phone: the keyboard leaves little of the form, and the field being typed into must keep it. */
  private fun pageTwoStaysInViewWithTheKeyboardUp() {
    openForm(pagedForm)
    flow.waitForTag("form.page.status")
    androidx.test.espresso.Espresso.closeSoftKeyboard()
    flow.tap("form.page.next")
    flow.waitForTag("form.input.b")
    // Nothing from an earlier run may be offering to resume a shape over the form.
    assertTrue("no resume offer over the form", absent("capture.resume"))
    // Straight to the node, not through node(): that scrolls the field into view, which is what is being checked.
    compose.onNodeWithTag("form.input.b").performClick()
    flow.waitFor(what = "the keyboard to open") { keyboardUp() }
    flow.settle()
    compose.onNodeWithTag("form.input.b").assertIsDisplayed()
    val box = compose.onNodeWithTag("form.input.b").getBoundsInRoot()
    assertTrue("the field has room, was ${box.bottom - box.top}", box.bottom - box.top >= 40.dp)
    // Its label is in view with it.
    compose.onNodeWithText("Habitat note", substring = true).assertIsDisplayed()
    compose.onNodeWithTag("form.input.b").performTextInput("gravel")
    flow.settle()
    compose.onNodeWithTag("form.input.b").assertIsDisplayed()
    assertTrue("the keyboard is still up", keyboardUp())
    Screenshots.captureScreen("form-mode-page-2-keyboard")
  }

  @Test
  fun aRequiredAnswerInAPlainGroupOnAnEarlierPageSendsThePersonThere() {
    openForm(
      schema(
        """{"id":"a","type":"text","label":"Stream name"}""",
        """{"id":"p2","type":"page","label":"Habitat"}""",
        """{"id":"g","type":"group","label":"Cover","children":[{"id":"gb","type":"text","label":"Canopy cover","required":true}]}""",
        """{"id":"p3","type":"page","label":"Finish"}""",
        """{"id":"c","type":"text","label":"Closing note"}""",
      ),
    )
    flow.waitForTag("form.page.status")
    flow.tap("form.page.next")
    flow.tap("form.page.next")
    flow.waitForTag("form.input.c")
    submit()
    // The error is on page 2, inside the group, and that is where the form goes.
    flow.waitForTag("form.error.gb")
    assertTrue(queued().isEmpty())
  }

  // --- the form change warning ---

  @Test
  fun aDraftStartedOnAnOlderSchemaIsWarnedAboutOnceAndThenNot() {
    openForm(schema(name))
    type("form.input.name", "Mill Creek")
    flow.waitFor(what = "the draft to be saved") { draftHas("Mill Creek") }
    // A fresh draft was started on the schema the layer has, so it is not warned about.
    assertTrue(absent("form.drift"))
    flow.tapUntil("form.back", "the form to close") { !flow.hasTag("capture.form") }

    // A download changes the layer's schema while the draft waits.
    runBlocking(Dispatchers.IO) {
      val layer = app.db.layers().forCollection(collectionId).first { it.layerKey == "points" }
      app.db.layers().upsertAll(listOf(layer.copy(schemaHash = "a-different-schema-hash")))
    }
    flow.reopenCollectionPage()
    flow.openDraft("the drift warning") { flow.hasTag("form.drift") }
    Screenshots.captureScreen("form-drift-warning")

    // Reviewing it clears the warning, and it stays cleared when the draft is opened again.
    flow.tapUntil("form.drift.dismiss", "the warning to go") { absent("form.drift") }
    flow.tapUntil("form.back", "the form to close") { !flow.hasTag("capture.form") }
    flow.reopenCollectionPage()
    flow.openDraft("the draft to open") { flow.hasTag("form.input.name") }
    assertTrue(absent("form.drift"))
  }

  // --- the whole thing, for the eye ---

  @Test
  fun screenshotsOfTheRichFormInLightAndDark() {
    openForm(schema(name, visits, signature, where, tag, soil, clip, doc), withPickList = true)
    flow.waitForTag("form.repeat.visits")
    addEntry()
    flow.waitForTag("form.input.visits[0].v")
    type("form.input.visits[0].v", "Visited after the storm")
    type("form.input.name", "Mill Creek")
    flow.settle()
    androidx.test.espresso.Espresso.closeSoftKeyboard()
    flow.settle()
    Screenshots.captureScreen("form-types-light")
    nightMode(true)
    waitForNight()
    flow.settle()
    flow.waitForTag("screen.form")
    Screenshots.captureScreen("form-types-dark")
  }

  private fun draftHas(text: String): Boolean = drafts().any { it.responseJson.contains(text) }
}
