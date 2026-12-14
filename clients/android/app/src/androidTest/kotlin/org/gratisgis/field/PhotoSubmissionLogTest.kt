// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field

import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import kotlinx.coroutines.runBlocking
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.SubmissionEntity
import org.gratisgis.field.feature.sync.FeatureEdit
import org.gratisgis.field.feature.sync.SubmissionLog
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/** Photos added to an existing record are listed in Recent as a photo update, and never hide another change. */
@RunWith(AndroidJUnit4::class)
class PhotoSubmissionLogTest {
  private lateinit var db: FieldDatabase

  @Before
  fun open() {
    db = Room.inMemoryDatabaseBuilder(ApplicationProvider.getApplicationContext<FieldApplication>(), FieldDatabase::class.java).build()
  }

  @After
  fun close() = db.close()

  private fun edit(op: String) = FeatureEdit(
    collectionId = "c1", op = op, dataLayerId = "dl", layerKey = "pts", globalId = "g1", geometry = null, properties = null,
    schemaHash = "h", ownerUserId = "u1", baseObservationId = null, portal = "p",
  )

  private val id = SubmissionEntity.idOf("c1", "dl", "pts", "g1")

  @Test
  fun photosAloneAreListedAsAPhotoUpdate() = runBlocking {
    SubmissionLog(db).photosAdded(edit("update"))
    assertEquals(SubmissionEntity.OP_PHOTO, db.submissions().get(id)?.op)
  }

  @Test
  fun photosKeepAnEarlierEditsOpAndAnEditReplacesThePhotoNote() = runBlocking {
    val log = SubmissionLog(db)
    log.saved(edit("insert"))
    log.photosAdded(edit("update"))
    assertEquals("insert", db.submissions().get(id)?.op)
    db.submissions().delete(id)
    log.photosAdded(edit("update"))
    log.saved(edit("update"))
    assertNotNull(db.submissions().get(id))
    assertEquals("update", db.submissions().get(id)?.op)
  }
}
