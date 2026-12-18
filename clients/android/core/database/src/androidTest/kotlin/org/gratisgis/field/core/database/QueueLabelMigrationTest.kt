// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import androidx.room.testing.MigrationTestHelper
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

/** v12 to v13 adds `queue.label`; a row queued before it keeps everything and reads the label as null. */
@RunWith(AndroidJUnit4::class)
class QueueLabelMigrationTest {

  @get:Rule
  val helper = MigrationTestHelper(InstrumentationRegistry.getInstrumentation(), FieldDatabase::class.java)

  @Test
  fun anExistingQueuedChangeKeepsItsValuesAndGainsAnEmptyLabel() {
    helper.createDatabase(DB, 12).apply {
      execSQL(
        "INSERT INTO queue (id, collectionId, op, dataLayerId, layerKey, globalId, geometryJson, propertiesJson, queuedAt, schemaHash, syncStatus, mayHaveReachedServer) " +
          "VALUES ('q', 'c', 'update', 'd', 'k', 'g', NULL, '{\"notes\":\"x\"}', '2026-12-18T00:00:00Z', 'h', 'pending', 0)",
      )
      close()
    }
    val db = helper.runMigrationsAndValidate(DB, 13, true, FieldDatabase.MIGRATION_12_13)
    db.query("SELECT op, propertiesJson, label FROM queue").use { c ->
      assertTrue(c.moveToFirst())
      assertEquals("update", c.getString(0))
      assertEquals("{\"notes\":\"x\"}", c.getString(1))
      assertTrue(c.isNull(2))
    }
  }

  private companion object {
    const val DB = "queue-label-migration-test"
  }
}
