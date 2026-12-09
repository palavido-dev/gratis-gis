// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import org.gratisgis.field.core.location.GpsFix
import org.gratisgis.field.core.location.ManualLocationSource
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LatLon
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.nio.file.Files

@OptIn(ExperimentalCoroutinesApi::class)
class PlacementCheckpointTest {

  private class Engine : PlacementEngine {
    override suspend fun validate(geometry: JsonObject, kind: GeometryKind) = emptyList<GeometryProblem>()
    override suspend fun stampGps(fieldsJson: String, properties: JsonObject, geometry: JsonElement?, fix: GpsFix?, requiredAccuracyM: Double?) = properties
  }

  private class Memory : PlacementCheckpoints {
    var saved: PlacementCheckpoint? = null
    var writes = 0
    override suspend fun save(checkpoint: PlacementCheckpoint?) {
      saved = checkpoint
      writes++
    }
    override suspend fun load() = saved
  }

  private val line = CaptureTemplate("dl", "lines", "Trails", GeometryKind.Line)
  private var now = 1_000_000L
  private lateinit var location: ManualLocationSource
  private val store = Memory()

  private fun vm(s: PlacementCheckpoints = store) = CaptureViewModel(location, Engine(), checkpoints = s).also {
    it.setTemplates(listOf(line))
  }

  @Before
  fun setUp() {
    Dispatchers.setMain(UnconfinedTestDispatcher())
    location = ManualLocationSource(permissionGranted = true, clock = { now })
  }

  @After
  fun tearDown() = Dispatchers.resetMain()

  @Test
  fun aHandPlacedVertexIsSavedAtOnceAndComesBackInANewViewModel() {
    val a = vm()
    a.start()
    a.placeAtReticle(LatLon(40.0, -75.0))
    a.placeAtReticle(LatLon(40.001, -75.0))
    assertEquals(2, store.saved?.vertices?.size)

    // The app was killed: a fresh view model finds the shape and offers it.
    val b = vm()
    b.loadResumable()
    assertEquals(2, b.resumable.value?.vertices?.size)
    b.resume()
    assertEquals(CapturePhase.Placing, b.state.value.phase)
    assertEquals(listOf(LatLon(40.0, -75.0), LatLon(40.001, -75.0)), b.state.value.vertices)
    assertNull(b.resumable.value)
  }

  @Test
  fun finishingCancellingOrDiscardingForgetsTheShape() {
    val a = vm()
    a.start()
    a.placeAtReticle(LatLon(40.0, -75.0))
    a.placeAtReticle(LatLon(40.001, -75.0))
    a.finish()
    // Kept, marked as finished, until the form has written its own draft.
    val placedId = store.saved?.placedId
    assertNotNull(placedId)
    a.placementHandedOn(placedId!!)
    assertNull("the form's draft has it now", store.saved)

    a.start()
    a.placeAtReticle(LatLon(41.0, -75.0))
    assertNotNull(store.saved)
    a.cancel()
    assertNull(store.saved)

    val b = vm()
    b.start()
    b.placeAtReticle(LatLon(42.0, -75.0))
    val c = vm()
    c.loadResumable()
    c.discardResumable()
    assertNull(store.saved)
  }

  @Test
  fun streamedVerticesAreSavedEveryTenthNotEveryOne() {
    val a = vm()
    a.start()
    a.startStream()
    val before = store.writes
    var lat = 40.0
    repeat(25) {
      now += 1_000
      lat += 5.0 / 111_195.0
      location.emit(lat, 0.0, accuracyM = 3.0)
    }
    val streamed = a.state.value.vertices.size
    assertTrue("the walk dropped vertices ($streamed)", streamed >= 20)
    assertEquals(streamed / StreamCheck.EVERY, store.writes - before)
  }

  @Test
  fun startingSomethingElseNeverThrowsAwayAnOfferedShapeFromAnotherLayer() {
    val other = CaptureTemplate("dl2", "trails2", "Other", GeometryKind.Line)
    store.saved = PlacementCheckpoint("dl/lines", listOf(LatLon(40.0, -75.0), LatLon(40.001, -75.0)), streamed = false)
    // The app reopened on a collection that has only the other layer: the offer for "dl/lines" is not shown.
    val v = CaptureViewModel(location, Engine(), checkpoints = store)
    v.setTemplates(listOf(other))
    v.loadResumable()
    assertNotNull(v.resumable.value)

    v.start()
    v.placeAtReticle(LatLon(10.0, 10.0))
    v.placeAtReticle(LatLon(10.001, 10.0))
    v.cancel()
    v.start()
    v.placeAtReticle(LatLon(11.0, 11.0))
    assertEquals("the earlier shape is still saved", "dl/lines", store.saved?.templateId)
    assertEquals(2, store.saved?.vertices?.size)
  }

  @Test
  fun aFinishedShapeIsKeptUntilItsDraftExistsAndNotOfferedOnceItDoes() {
    val a = vm()
    a.start()
    a.placeAtReticle(LatLon(40.0, -75.0))
    a.placeAtReticle(LatLon(40.001, -75.0))
    a.finish()
    val id = store.saved!!.placedId!!

    // Killed before the form wrote its draft: the shape is offered.
    val b = vm()
    b.loadResumable { false }
    assertEquals(2, b.resumable.value?.vertices?.size)

    // Killed after the draft was written: it is in the drafts list, so it is not offered, and the file goes.
    val c = vm()
    c.loadResumable { it == id }
    assertNull(c.resumable.value)
    assertNull(store.saved)
  }

  @Test
  fun aShapeWhoseFormIsReopeningIsNotOfferedAndIsClearedOnceItsDraftIsWritten() {
    store.saved = PlacementCheckpoint("dl/lines", listOf(LatLon(40.0, -75.0), LatLon(40.001, -75.0)), streamed = false, placedId = "feature-1")
    val v = vm()
    v.loadResumable(openFormFor = "feature-1") { false }
    assertNull("no duplicate offer while the form reopens", v.resumable.value)
    assertNotNull("kept until the draft is written", store.saved)
    v.placementHandedOn("feature-1")
    assertNull(store.saved)
  }

  @Test
  fun aShapeIsNotOfferedWhileAnotherIsBeingPlaced() {
    val a = vm()
    a.start()
    a.placeAtReticle(LatLon(40.0, -75.0))
    a.loadResumable()
    assertNull(a.resumable.value)
  }

  @Test
  fun theFileStoreRoundTripsAndKeepsToItsOwner() = runBlocking {
    val dir = Files.createTempDirectory("cp").toFile()
    val file = File(dir, "placing.json")
    var who: String? = "u1@portal"
    val files = FilePlacementCheckpoints(file, { who })
    val cp = PlacementCheckpoint(
      "dl/lines", listOf(LatLon(40.0, -75.0), LatLon(40.5, -75.5)), streamed = true,
      collectionId = "c1", collectionName = "Trail survey",
    )
    files.save(cp)
    assertEquals(cp, files.load())
    who = "someone-else@portal"
    assertNull("another account's shape is never offered", files.load())
    who = null
    assertNull(files.load())
    files.save(null)
    assertTrue(!file.exists())
  }

  private val other = CaptureTemplate("dl2", "trails2", "Other", GeometryKind.Line)

  @Test
  fun aShapeIsSavedWithTheCollectionItWasDrawnIn() {
    val a = CaptureViewModel(location, Engine(), checkpoints = store)
    a.setTemplates(listOf(line), "c1", "Trail survey")
    a.start()
    a.placeAtReticle(LatLon(40.0, -75.0))
    assertEquals("c1", store.saved?.collectionId)
    assertEquals("Trail survey", store.saved?.collectionName)
  }

  @Test
  fun resumingFromAnotherCollectionAsksForItAndCarriesOnOnceItsLayersArrive() {
    store.saved = PlacementCheckpoint("dl/lines", listOf(LatLon(40.0, -75.0), LatLon(40.001, -75.0)), streamed = false, collectionId = "c1", collectionName = "Trail survey")
    val v = CaptureViewModel(location, Engine(), checkpoints = store)
    v.setTemplates(listOf(other), "c2", "Other collection")
    v.loadResumable()
    assertNotNull(v.resumable.value)

    v.resume()
    assertEquals("c1", v.openCollection.value)
    assertEquals(CapturePhase.Idle, v.state.value.phase)
    // The screen is still on the first collection: nothing starts.
    v.setTemplates(listOf(other), "c2", "Other collection")
    assertEquals(CapturePhase.Idle, v.state.value.phase)

    v.setTemplates(listOf(line), "c1", "Trail survey")
    assertEquals(CapturePhase.Placing, v.state.value.phase)
    assertEquals(2, v.state.value.vertices.size)
    assertNull(v.openCollection.value)
    assertNull(v.resumable.value)
  }

  @Test
  fun aStaleListWithoutTheLayerNeverDeletesTheShapeAndALaterListStillResumes() {
    store.saved = PlacementCheckpoint("dl/lines", listOf(LatLon(40.0, -75.0), LatLon(40.001, -75.0)), streamed = false, collectionId = "c1", collectionName = "Trail survey")
    val v = CaptureViewModel(location, Engine(), checkpoints = store)
    v.setTemplates(listOf(other), "c2", "Other collection")
    v.loadResumable()
    v.resume()
    // The cached rows of a live collection lack the layer; the person is told, nothing is deleted.
    v.setTemplates(listOf(other), "c1", "Trail survey")
    assertNotNull(v.resumable.value)
    assertNotNull(store.saved)
    assertNull(v.openCollection.value)
    assertTrue(v.layerGone.value)

    // The fresh list arrives with the layer: Resume now carries on.
    v.setTemplates(listOf(line, other), "c1", "Trail survey")
    assertTrue(!v.layerGone.value)
    v.resume()
    assertEquals(CapturePhase.Placing, v.state.value.phase)
    assertEquals(2, v.state.value.vertices.size)
  }

  @Test
  fun resumingWhereTheLayerIsStillMissingSaysSoAndDiscardLetsItGo() {
    store.saved = PlacementCheckpoint("dl/lines", listOf(LatLon(40.0, -75.0), LatLon(40.001, -75.0)), streamed = false, collectionId = "c1", collectionName = "Trail survey")
    val v = CaptureViewModel(location, Engine(), checkpoints = store)
    v.setTemplates(listOf(other), "c1", "Trail survey")
    v.loadResumable()
    v.resume()
    assertTrue(v.layerGone.value)
    assertNull(v.openCollection.value)
    v.discardResumable()
    assertNull(store.saved)
    assertTrue(!v.layerGone.value)
  }

  @Test
  fun discardingFromAnotherCollectionFreesNewShapesToBeSaved() {
    store.saved = PlacementCheckpoint("dl/lines", listOf(LatLon(40.0, -75.0), LatLon(40.001, -75.0)), streamed = false, collectionId = "c1", collectionName = "Trail survey")
    val v = CaptureViewModel(location, Engine(), checkpoints = store)
    v.setTemplates(listOf(other), "c2", "Other collection")
    v.loadResumable()
    v.discardResumable()
    v.start()
    v.placeAtReticle(LatLon(10.0, 10.0))
    assertEquals("dl2/trails2", store.saved?.templateId)
    assertEquals("c2", store.saved?.collectionId)
  }

  private object StreamCheck {
    const val EVERY = CaptureViewModel.CHECKPOINT_EVERY
  }
}
