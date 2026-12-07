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

/** v9 to v10 adds the `submission` table; nothing existing changes. */
@RunWith(AndroidJUnit4::class)
class SubmissionMigrationTest {

  @get:Rule
  val helper = MigrationTestHelper(InstrumentationRegistry.getInstrumentation(), FieldDatabase::class.java)

  @Test
  fun theNewTableIsThereAndEmptyAndTheMigratedDatabaseMatchesTheSchema() {
    helper.createDatabase(DB, 9).close()
    val db = helper.runMigrationsAndValidate(DB, 10, true, FieldDatabase.MIGRATION_9_10)
    db.query("SELECT COUNT(*) FROM submission").use { c ->
      assertTrue(c.moveToFirst())
      assertEquals(0, c.getInt(0))
    }
  }

  private companion object {
    const val DB = "submission-migration-test"
  }
}
