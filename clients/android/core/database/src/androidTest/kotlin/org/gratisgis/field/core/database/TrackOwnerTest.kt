// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Recorded tracks belong to the person who recorded them. */
@RunWith(AndroidJUnit4::class)
class TrackOwnerTest {
  private lateinit var db: FieldDatabase

  @Before
  fun open() {
    db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext<Context>(), FieldDatabase::class.java).build()
  }

  @After
  fun close() = db.close()

  private fun track(id: String, user: String?, portal: String?) =
    TrackEntity(id = id, name = id, startedAt = "2026-12-25T10:00:00Z", ownerUserId = user, portal = portal)

  @Test
  fun aPersonSeesOnlyTheirOwnTracks() = runBlocking {
    db.tracks().insertTrack(track("a", "u1", "p"))
    db.tracks().insertTrack(track("b", "u2", "p"))
    db.tracks().insertTrack(track("c", "u1", "other"))
    db.tracks().insertTrack(track("old", null, null))
    assertEquals(listOf("a"), db.tracks().observeFor("u1", "p").first().map { it.id })
    assertEquals(listOf("b"), db.tracks().observeFor("u2", "p").first().map { it.id })
    assertEquals(1, db.tracks().countUnowned())
  }

  @Test
  fun clearingAnAccountDeletesOnlyItsTracksAndTheirPoints() = runBlocking {
    db.tracks().insertTrack(track("a", "u1", "p"))
    db.tracks().insertPoint(TrackPointEntity(trackId = "a", lat = 1.0, lon = 2.0, fixAtMs = 1L, source = "device"))
    db.tracks().insertTrack(track("b", "u2", "p"))
    db.tracks().insertTrack(track("old", null, null))
    assertEquals(1, db.tracks().deleteFor("u1", "p"))
    assertEquals(emptyList<TrackPointEntity>(), db.tracks().points("a"))
    assertEquals(listOf("b"), db.tracks().observeFor("u2", "p").first().map { it.id })
    assertEquals("a track with no recorded owner is never deleted by a clear", 1, db.tracks().countUnowned())
  }
}
