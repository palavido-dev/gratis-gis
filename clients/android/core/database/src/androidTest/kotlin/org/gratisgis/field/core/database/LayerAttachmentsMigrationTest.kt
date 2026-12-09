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
 * v8 to v9 adds `layer.attachmentsEnabled`. A layer cached before it
 * keeps taking photos (the column defaults to on), and the migrated
 * database matches the exported v9 schema.
 */
@RunWith(AndroidJUnit4::class)
class LayerAttachmentsMigrationTest {

  @get:Rule
  val helper = MigrationTestHelper(InstrumentationRegistry.getInstrumentation(), FieldDatabase::class.java)

  @Test
  fun anExistingLayerKeepsAttachmentsOn() {
    helper.createDatabase(DB, 8).apply {
      execSQL(
        "INSERT INTO layer (collectionId, dataLayerId, layerKey, label, geometryType, fieldsJson, schemaHash, editingPolicy, addable, boundFormItemId) " +
          "VALUES ('c1', 'dl1', 'points', 'Points', 'Point', '[]', 'h', 'all-rows', 1, NULL)",
      )
      close()
    }

    val db = helper.runMigrationsAndValidate(DB, 9, true, FieldDatabase.MIGRATION_8_9)

    db.query("SELECT attachmentsEnabled FROM layer WHERE layerKey = 'points'").use { c ->
      assertTrue(c.moveToFirst())
      assertEquals(1, c.getInt(0))
    }
    db.execSQL("UPDATE layer SET attachmentsEnabled = 0 WHERE layerKey = 'points'")
    db.query("SELECT attachmentsEnabled FROM layer").use { c ->
      assertTrue(c.moveToFirst())
      assertEquals(0, c.getInt(0))
    }
  }

  private companion object {
    const val DB = "layer-attachments-migration-test"
  }
}
