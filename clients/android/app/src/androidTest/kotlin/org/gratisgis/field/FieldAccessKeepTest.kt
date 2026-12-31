// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.feature.sync.CollectionFieldAccess
import org.gratisgis.field.feature.sync.FieldAccessRefresh
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * Keeping what the portal said this person may do writes only that person's own record. The layer rows are the layer's own
 * setting from the download and are never written, so a download landing at the same moment is never overwritten, and
 * another person on the phone still has Add.
 */
@RunWith(AndroidJUnit4::class)
class FieldAccessKeepTest {
  private lateinit var db: FieldDatabase
  private val me = AccountScope("me", "https://p.example/api")
  private val other = AccountScope("other", "https://p.example/api")
  private val refused = CollectionFieldAccess.decode("""{"layers":[{"dataLayerId":"dl","layerKey":"pts","canAdd":false}]}""")!!
  private val allowed = CollectionFieldAccess.decode("""{"layers":[{"dataLayerId":"dl","layerKey":"pts","canAdd":true}]}""")!!

  @Before
  fun open() {
    db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext<Context>(), FieldDatabase::class.java).build()
  }

  @After
  fun close() = db.close()

  private fun layer() = LayerEntity("c", "dl", "pts", "Points", "Point", "[]", "h", "all-rows", true, null)

  @Test
  fun keepingAnAnswerLeavesTheLayerRowsAlone() = runBlocking {
    db.layers().upsertAll(listOf(layer()))
    FieldAccessRefresh.keepInDatabase(db, me, "c", refused)
    assertTrue("the row is still the layer's own setting", db.layers().get("c", "dl", "pts")!!.addable)
    assertFalse(CollectionFieldAccess.lowerAdd(db, "c", me, db.layers().forCollection("c")).single().addable)
  }

  @Test
  fun anotherPersonOnThePhoneKeepsAdd() = runBlocking {
    db.layers().upsertAll(listOf(layer()))
    FieldAccessRefresh.keepInDatabase(db, me, "c", refused)
    assertTrue(CollectionFieldAccess.lowerAdd(db, "c", other, db.layers().forCollection("c")).single().addable)
    assertNull(CollectionFieldAccess.load(db, "c", other))
  }

  @Test
  fun addComesBackAtTheNextAnswerWithoutADownload() = runBlocking {
    db.layers().upsertAll(listOf(layer()))
    FieldAccessRefresh.keepInDatabase(db, me, "c", refused)
    assertFalse(CollectionFieldAccess.lowerAdd(db, "c", me, db.layers().forCollection("c")).single().addable)
    FieldAccessRefresh.keepInDatabase(db, me, "c", allowed)
    assertEquals(true, CollectionFieldAccess.lowerAdd(db, "c", me, db.layers().forCollection("c")).single().addable)
  }
}

/**
 * A record the portal refused for a view-only layer stays on the phone, and Retry (by the row's own id) puts it back in line,
 * refusal cleared, so the next send takes it.
 */
@RunWith(AndroidJUnit4::class)
class RefusedRecordRetryTest {
  private lateinit var db: FieldDatabase

  @Before
  fun open() {
    db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext<Context>(), FieldDatabase::class.java).build()
  }

  @After
  fun close() = db.close()

  @Test
  fun retryPutsARefusedRecordBackInLineAndItIsSendableAgain() = runBlocking {
    val refused = org.gratisgis.field.core.database.QueueEntity(
      id = "q-1", collectionId = "c", op = "insert", dataLayerId = "dl", layerKey = "pts", globalId = "g1", geometryJson = null,
      propertiesJson = "{}", queuedAt = "2026-12-28T00:00:00Z", schemaHash = "h", syncStatus = "rejected",
      failureJson = """{"code":"sync.serverRefused"}""", lastAttemptAt = "2026-12-28T00:01:00Z", retryCount = 1,
      ownerUserId = "me", portal = "https://p.example/api",
    )
    db.queue().upsert(refused)
    assertEquals(0, db.queue().sendable().size)
    assertEquals(1, db.queue().requeue("c", "q-1"))
    val back = db.queue().get("c", "q-1")!!
    assertEquals("pending", back.syncStatus)
    assertNull(back.failureJson)
    assertEquals(listOf("q-1"), db.queue().sendable().map { it.id })
    assertEquals(listOf("c"), db.queue().queuedCollectionIds())
  }
}
