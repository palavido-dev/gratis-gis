// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import androidx.room.testing.MigrationTestHelper
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import androidx.test.ext.junit.runners.AndroidJUnit4

/**
 * v5 to v6 adds the `blob` table. Existing rows must survive, and the
 * migrated database must match the exported v6 schema (Room checks
 * columns, keys and indices).
 */
@RunWith(AndroidJUnit4::class)
class BlobMigrationTest {

  @get:Rule
  val helper = MigrationTestHelper(InstrumentationRegistry.getInstrumentation(), FieldDatabase::class.java)

  @Test
  fun migratesFromV5KeepingExistingRowsAndAddingTheBlobTable() {
    helper.createDatabase(DB, 5).apply {
      execSQL(
        "INSERT INTO draft (id, collectionId, formId, layerKey, dataLayerId, responseJson, updatedAt, ownerUserId, portal) " +
          "VALUES ('d1', 'c1', 'f1', 'points', 'dl1', '{}', '2026-12-01T00:00:00Z', 'u1', 'https://p.example/api')",
      )
      close()
    }

    val db = helper.runMigrationsAndValidate(DB, 6, true, FieldDatabase.MIGRATION_5_6)

    db.query("SELECT id, ownerUserId FROM draft").use { c ->
      assertTrue(c.moveToFirst())
      assertEquals("d1", c.getString(0))
      assertEquals("u1", c.getString(1))
    }
    db.execSQL(
      "INSERT INTO blob (id, collectionId, dataLayerId, layerKey, globalId, fieldKey, fileName, mimeType, sizeBytes, filePath, " +
        "capturedAt, ownerUserId, portal, state, retryCount, lastAttemptAt, storageKey, storageUrl, failureJson, storedAt) " +
        "VALUES ('b1', 'c1', 'dl1', 'points', 'g1', 'photo', 'p.jpg', 'image/jpeg', 10, '/x', '2026-12-01T00:00:00Z', " +
        "'u1', 'https://p.example/api', 'pending', 0, NULL, NULL, NULL, NULL, NULL)",
    )
    db.query("SELECT COUNT(*) FROM blob").use { c ->
      assertTrue(c.moveToFirst())
      assertEquals(1, c.getInt(0))
    }
  }

  private companion object {
    const val DB = "migration-test"
  }
}
