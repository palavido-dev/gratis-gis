// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.coroutines.delay
import kotlinx.coroutines.test.runTest
import org.gratisgis.field.core.database.LayerEntity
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
  fun addIsLoweredWherePortalSaysNoAndNeverRaised() {
    val access = CollectionFieldAccess.decode(answer)!!
    val changed = FieldAccessRefresh.withAddLowered(listOf(layer("pts", true), layer("other", true)), access)
    assertEquals(listOf("pts"), changed.map { it.layerKey })
    assertTrue(changed.all { !it.addable })
    val raised = CollectionFieldAccess.decode("""{"layers":[{"dataLayerId":"dl","layerKey":"pts","canAdd":true}]}""")!!
    assertTrue("a layer that was off stays off until the next download", FieldAccessRefresh.withAddLowered(listOf(layer("pts", false)), raised).isEmpty())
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
