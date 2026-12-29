// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.coroutines.delay
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runTest
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.core.database.QueueEntity
import org.gratisgis.field.core.network.FieldAccessCheck
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class FieldAccessRefreshTest {
  private val answer = """{"layers":[{"dataLayerId":"dl","layerKey":"pts","canAdd":false,"canEdit":false,"canDelete":false,"editRows":"own"}]}"""

  private fun layer(key: String, addable: Boolean) = LayerEntity(
    collectionId = "c", dataLayerId = "dl", layerKey = key, label = key, geometryType = "Point", fieldsJson = "[]",
    schemaHash = "h", editingPolicy = "all-rows", addable = addable, boundFormItemId = null,
  )

  @Test
  fun anAnswerThatNamesLayersIsKept() {
    val kept = FieldAccessRefresh.accessToKeep(FieldAccessCheck.Answered(answer))
    assertNotNull(kept)
    assertEquals(false, kept!!.entry("dl", "pts")!!.canAdd)
  }

  @Test
  fun aRefusalNoAnswerOrAnUnreadableAnswerChangesNothing() {
    assertNull(FieldAccessRefresh.accessToKeep(FieldAccessCheck.Refused))
    assertNull(FieldAccessRefresh.accessToKeep(FieldAccessCheck.NoAnswer))
    assertNull(FieldAccessRefresh.accessToKeep(null))
    assertNull(FieldAccessRefresh.accessToKeep(FieldAccessCheck.Answered("not json")))
    assertNull("an answer naming no layer is not a decision", FieldAccessRefresh.accessToKeep(FieldAccessCheck.Answered("""{"layers":[]}""")))
  }

  @Test
  fun addIsOffOnlyForTheAccountThePortalRefusedAndTheLayerRowIsUntouched() {
    val layers = listOf(layer("pts", true), layer("other", true))
    val refused = CollectionFieldAccess.decode(answer)!!
    val lowered = refused.lowerAdd(layers)
    assertEquals(listOf(false, true), lowered.map { it.addable })
    // The rows themselves are the layer's own setting from the download: another person on the phone still reads Add on.
    assertEquals(listOf(true, true), layers.map { it.addable })
    val another = CollectionFieldAccess.decode("""{"layers":[{"dataLayerId":"dl","layerKey":"pts","canAdd":true}]}""")!!
    assertEquals(listOf(true, true), another.lowerAdd(layers).map { it.addable })
  }

  @Test
  fun addComesBackAtTheNextAnswerThatAllowsIt() {
    val layers = listOf(layer("pts", true))
    val before = CollectionFieldAccess.decode(answer)!!.lowerAdd(layers)
    assertFalse(before.single().addable)
    val later = CollectionFieldAccess.decode("""{"layers":[{"dataLayerId":"dl","layerKey":"pts","canAdd":true}]}""")!!
    assertTrue(later.lowerAdd(layers).single().addable)
  }

  @Test
  fun aLayerThatIsOffByItsOwnSettingStaysOff() {
    val allowed = CollectionFieldAccess.decode("""{"layers":[{"dataLayerId":"dl","layerKey":"pts","canAdd":true}]}""")!!
    assertFalse(allowed.lowerAdd(listOf(layer("pts", false))).single().addable)
  }

  private val me = AccountScope("me", "https://p.example/api")

  private fun row(id: String, collection: String, owner: String?, status: String) = QueueEntity(
    id = id, collectionId = collection, op = "insert", dataLayerId = "dl", layerKey = "pts", globalId = id, geometryJson = null,
    propertiesJson = "{}", queuedAt = "2026-12-28T00:00:00Z", schemaHash = "h", syncStatus = status, failureJson = null,
    lastAttemptAt = null, retryCount = null, ownerUserId = owner, portal = "https://p.example/api",
  )

  private fun file(id: String, collection: String, owner: String?, state: String) = BlobEntity(
    id = id, collectionId = collection, dataLayerId = "dl", layerKey = "pts", globalId = id, fieldKey = null, fileName = "a.jpg",
    mimeType = "image/jpeg", sizeBytes = 1, filePath = "/a", capturedAt = "2026-12-28T00:00:00Z", ownerUserId = owner,
    portal = "https://p.example/api", state = state, retryCount = 0, lastAttemptAt = null, storageKey = null, storageUrl = null,
    failureJson = null,
  )

  @Test
  fun onlyCollectionsWithThisPersonsSendableWorkAreChecked() {
    val queue = listOf(
      row("1", "mine", "me", "pending"),
      row("2", "theirs", "someone", "pending"),
      row("3", "refused", "me", "rejected"),
      row("4", "mine", "me", "failed"),
      row("5", "sending", "me", "syncing"),
    )
    val blobs = listOf(file("b1", "photos", "me", "insert-sent"), file("b2", "theirs-photos", "someone", "pending"), file("b3", "held", "me", "held"))
    assertEquals(listOf("mine", "photos"), FieldAccessRefresh.collectionsWithWork(me, queue, blobs, emptyList()))
  }

  @Test
  fun manySlowChecksAreGivenOneLimitBetweenThemAndKeepNothing() = runTest {
    var kept = 0
    val ids = (1..10).map { "c$it" }
    val kept2 = FieldAccessRefresh.refreshAll(ids, totalMs = 8_000, check = {
      delay(60_000)
      FieldAccessCheck.Answered(answer)
    }, keep = { _, _ -> kept += 1 })
    assertEquals(0, kept2)
    assertEquals(0, kept)
    // Virtual time: ten checks one after another would have taken 600 s; side by side they stop at the one limit.
    assertEquals(8_000L, currentTime)
  }

  @Test
  fun checksRunSideBySideSoOneSlowCollectionDoesNotHoldBackTheOthers() = runTest {
    val kept = mutableListOf<String>()
    val n = FieldAccessRefresh.refreshAll(listOf("slow", "fast", "also-fast"), totalMs = 8_000, check = {
      if (it == "slow") delay(60_000)
      FieldAccessCheck.Answered(answer)
    }, keep = { id, _ -> kept += id })
    assertEquals(2, n)
    assertEquals(setOf("fast", "also-fast"), kept.toSet())
    assertEquals(8_000L, currentTime)
  }

  @Test
  fun aSlowCheckIsGivenUpOnAndKeepsNothing() = runTest {
    var kept = 0
    val done = FieldAccessRefresh.refresh("c", timeoutMs = 1_000, check = {
      delay(60_000)
      FieldAccessCheck.Answered(answer)
    }, keep = { kept += 1 })
    assertFalse(done)
    assertEquals(0, kept)
  }

  @Test
  fun aCheckThatFailsOrIsRefusedKeepsNothingAndNeverThrows() = runTest {
    var kept = 0
    assertFalse(FieldAccessRefresh.refresh("c", check = { throw java.io.IOException("no route") }, keep = { kept += 1 }))
    assertFalse(FieldAccessRefresh.refresh("c", check = { FieldAccessCheck.Refused }, keep = { kept += 1 }))
    assertFalse(FieldAccessRefresh.refresh("c", check = { FieldAccessCheck.NoAnswer }, keep = { kept += 1 }))
    assertEquals(0, kept)
  }

  @Test
  fun anAnswerIsKeptOnce() = runTest {
    val keptAccess = mutableListOf<CollectionFieldAccess>()
    assertTrue(FieldAccessRefresh.refresh("c", check = { FieldAccessCheck.Answered(answer) }, keep = { keptAccess += it }))
    assertEquals(1, keptAccess.size)
  }

  @Test
  fun aFailureWhileKeepingIsNotPassedOn() = runTest {
    assertFalse(FieldAccessRefresh.refresh("c", check = { FieldAccessCheck.Answered(answer) }, keep = { error("disk full") }))
  }
}
