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

/**
 * v6 to v7 gives a draft the place it was started at. A draft from
 * before has no place and is dropped; the migrated database matches the
 * exported v7 schema, and a draft can be written with and read back with
 * its geometry and fix.
 */
@RunWith(AndroidJUnit4::class)
class DraftGeometryMigrationTest {

  @get:Rule
  val helper = MigrationTestHelper(InstrumentationRegistry.getInstrumentation(), FieldDatabase::class.java)

  @Test
  fun dropsPlacelessDraftsAndAddsTheGeometryColumns() {
    helper.createDatabase(DB, 6).apply {
      execSQL(
        "INSERT INTO draft (id, collectionId, formId, layerKey, dataLayerId, responseJson, updatedAt, ownerUserId, portal) " +
          "VALUES ('d1', 'c1', 'f1', 'points', 'dl1', '{}', '2026-12-01T00:00:00Z', 'u1', 'https://p.example/api')",
      )
      close()
    }

    val db = helper.runMigrationsAndValidate(DB, 7, true, FieldDatabase.MIGRATION_6_7)

    db.query("SELECT COUNT(*) FROM draft").use { c ->
      assertTrue(c.moveToFirst())
      assertEquals(0, c.getInt(0))
    }
    db.execSQL(
      "INSERT INTO draft (id, collectionId, formId, layerKey, dataLayerId, responseJson, updatedAt, ownerUserId, portal, geometryJson, gpsFixJson) " +
        "VALUES ('d2', 'c1', 'f1', 'points', 'dl1', '{}', '2026-12-01T00:00:00Z', 'u1', 'https://p.example/api', " +
        "'{\"type\":\"Point\",\"coordinates\":[-81.6,38.3]}', NULL)",
    )
    db.query("SELECT geometryJson, gpsFixJson FROM draft WHERE id = 'd2'").use { c ->
      assertTrue(c.moveToFirst())
      assertTrue(c.getString(0).contains("Point"))
      assertTrue(c.isNull(1))
    }
  }

  private companion object {
    const val DB = "draft-migration-test"
  }
}
