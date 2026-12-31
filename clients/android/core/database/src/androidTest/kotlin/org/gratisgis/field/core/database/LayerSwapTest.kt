// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import android.content.Context
import androidx.room.Room
import androidx.room.withTransaction
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** An update swaps a collection's layers and the rows that go with them in one step. */
@RunWith(AndroidJUnit4::class)
class LayerSwapTest {
  private lateinit var db: FieldDatabase

  @Before
  fun open() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    db = Room.inMemoryDatabaseBuilder(context, FieldDatabase::class.java).build()
  }

  @After
  fun close() = db.close()

  private fun layer(key: String, label: String) = LayerEntity(
    collectionId = "c1", dataLayerId = "dl", layerKey = key, label = label, geometryType = "Point", fieldsJson = "[]",
    schemaHash = "h", editingPolicy = "all-rows", addable = true, boundFormItemId = null,
  )

  private fun form(id: String, json: String) = FormEntity(id = id, schemaJson = json, requiredEngineVersion = null, cachedAt = "t")

  @Test
  fun theNewLayersAndTheirRowsAreSavedTogether() = runBlocking {
    db.replaceLayers("c1", listOf(layer("a", "Old")), listOf(form("links", "old")))
    db.replaceLayers("c1", listOf(layer("b", "New")), listOf(form("links", "new")))
    assertEquals(listOf("b"), db.layers().forCollection("c1").map { it.layerKey })
    assertEquals("new", db.forms().get("links")?.schemaJson)
  }

  @Test
  fun anUpdateThatFailsPartWayLeavesTheOldLayersAndRows() = runBlocking {
    db.replaceLayers("c1", listOf(layer("a", "Old")), listOf(form("links", "old")))
    // The swap joins an outer transaction that fails right after it, the way a download that stops after the swap
    // (or a kill, or a full disk) would: nothing of the new set may remain.
    try {
      db.withTransaction {
        db.replaceLayers("c1", listOf(layer("b", "New")), listOf(form("links", "new")))
        error("the download stops here")
      }
      fail("the outer transaction should have failed")
    } catch (_: IllegalStateException) {
    }
    val layers = db.layers().forCollection("c1")
    assertEquals(listOf("a"), layers.map { it.layerKey })
    assertEquals("Old", layers.first().label)
    assertEquals("old", db.forms().get("links")?.schemaJson)
  }
}
