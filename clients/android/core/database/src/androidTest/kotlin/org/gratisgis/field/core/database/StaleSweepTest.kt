// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * A full pull drops the rows it did not write, but not a feature this phone sent after the pull
 * began: that one is newer than what the pull saw.
 */
@RunWith(AndroidJUnit4::class)
class StaleSweepTest {
  private lateinit var db: FieldDatabase

  @Before
  fun open() {
    val context = ApplicationProvider.getApplicationContext<Context>()
    db = Room.inMemoryDatabaseBuilder(context, FieldDatabase::class.java).build()
  }

  @After
  fun close() = db.close()

  private fun row(id: String, at: String) = FeatureEntity("c1", "dl1", "points", id, "{}", at)

  @Test
  fun aFeatureSentAfterThePullBeganSurvivesTheSweep() = runBlocking {
    val pullStamp = "2026-12-05T04:30:00.000Z"
    db.features().insertAll(
      listOf(
        row("written-by-pull", pullStamp),
        row("gone-from-server", "2026-12-04T10:00:00Z"),
        // Different text forms of the same kind of instant must compare as times, not as strings.
        row("older-no-millis", "2026-12-05T04:29:59Z"),
        row("sent-during-pull", "2026-12-05T04:30:02.500Z"),
      ),
    )
    db.features().deleteStaleForLayer("c1", "dl1", "points", pullStamp, pullStamp)
    val left = db.features().forLayer("c1", "dl1", "points").map { it.globalId }.sorted()
    assertEquals(listOf("sent-during-pull", "written-by-pull"), left)
  }

  @Test
  fun pruneDropsOnlyOldCopiesOfThatCollection() = runBlocking {
    db.features().insertAll(
      listOf(
        row("old", "2026-10-01T10:00:00Z"),
        row("recent", "2026-12-06T10:00:00Z"),
        FeatureEntity("c2", "dl1", "points", "other-old", "{}", "2026-10-01T10:00:00Z"),
      ),
    )
    db.features().deleteCachedBefore("c1", "2026-11-07T00:00:00Z")
    assertEquals(listOf("recent"), db.features().forLayer("c1", "dl1", "points").map { it.globalId })
    assertEquals(listOf("other-old"), db.features().forLayer("c2", "dl1", "points").map { it.globalId })
  }
}
