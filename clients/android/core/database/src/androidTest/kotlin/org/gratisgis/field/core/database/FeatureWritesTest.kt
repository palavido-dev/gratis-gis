// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Anything built from the feature rows (the pick list's index) is current only while this count has not moved. */
@RunWith(AndroidJUnit4::class)
class FeatureWritesTest {
  private lateinit var db: FieldDatabase

  @Before
  fun open() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    db = Room.inMemoryDatabaseBuilder(context, FieldDatabase::class.java).build()
  }

  @After
  fun close() = db.close()

  private fun row(json: String, layer: String = "points") = FeatureEntity("c1", "dl1", layer, "f1", json, "2026-12-05T04:30:00Z")

  /** The count moves a moment after a write (the table is watched asynchronously). */
  private suspend fun settled(): Long {
    var last = FeatureWrites.of(db, "c1", "dl1", "points")
    repeat(20) {
      delay(50)
      val now = FeatureWrites.of(db, "c1", "dl1", "points")
      if (now == last) return now
      last = now
    }
    return last
  }

  @Test
  fun anEditThatKeepsTheSameLengthStillMovesTheCount() = runBlocking {
    FeatureWrites.of(db, "c1", "dl1", "points")
    db.features().insertAll(listOf(row("""{"properties":{"name":"Elm"}}""")))
    val first = settled()
    assertTrue(first > 0)
    // "Oak" is as long as "Elm": a check that looks at sizes would call the layer unchanged.
    db.features().insertAll(listOf(row("""{"properties":{"name":"Oak"}}""")))
    val second = settled()
    assertTrue("count did not move: $first then $second", second > first)
    assertEquals(second, settled())
  }

  @Test
  fun aClearMovesItToo() = runBlocking {
    FeatureWrites.of(db, "c1", "dl1", "points")
    db.features().insertAll(listOf(row("{}")))
    val before = settled()
    db.features().deleteForCollection("c1")
    assertTrue(settled() > before)
  }

  @Test
  fun aWriteToAnotherLayerLeavesThisLayersCountAlone() = runBlocking {
    val before = FeatureWrites.of(db, "c1", "dl1", "points")
    db.features().insertAll(listOf(row("{}", layer = "lines")))
    db.features().insertAll(listOf(row("{}", layer = "lines")))
    assertEquals(before, FeatureWrites.of(db, "c1", "dl1", "points"))
    assertTrue(FeatureWrites.of(db, "c1", "dl1", "lines") > 0)
    db.features().insertAll(listOf(row("{}")))
    assertTrue(FeatureWrites.of(db, "c1", "dl1", "points") > before)
  }
}
