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

/** v11 to v12 adds `layer.syncClipFingerprint`; existing layers keep their cursor and read it as null. */
@RunWith(AndroidJUnit4::class)
class ClipFingerprintMigrationTest {

  @get:Rule
  val helper = MigrationTestHelper(InstrumentationRegistry.getInstrumentation(), FieldDatabase::class.java)

  @Test
  fun anExistingLayerKeepsItsCursorAndGainsAnEmptyFingerprint() {
    helper.createDatabase(DB, 11).apply {
      execSQL(
        "INSERT INTO layer (collectionId, dataLayerId, layerKey, label, geometryType, fieldsJson, schemaHash, editingPolicy, addable, boundFormItemId, syncVersion, syncBboxJson, attachmentsEnabled) " +
          "VALUES ('c', 'd', 'k', 'L', NULL, '[]', 'h', 'open', 1, NULL, 42, NULL, 1)",
      )
      close()
    }
    val db = helper.runMigrationsAndValidate(DB, 12, true, FieldDatabase.MIGRATION_11_12)
    db.query("SELECT syncVersion, syncClipFingerprint FROM layer").use { c ->
      assertTrue(c.moveToFirst())
      assertEquals(42L, c.getLong(0))
      assertTrue(c.isNull(1))
    }
  }

  private companion object {
    const val DB = "clip-fingerprint-migration-test"
  }
}
