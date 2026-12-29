// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import androidx.sqlite.db.SupportSQLiteDatabase
import java.util.Collections
import java.util.WeakHashMap

/**
 * A count of writes to ONE layer's rows in the feature table, kept by database triggers, so it goes up for every write
 * whoever makes it (a sync, an edit that keeps a value the same length, a clear) and never for a write to another layer.
 * Something built from a layer's rows, like the pick list's index, is current only while that layer's count has not moved.
 *
 * The count lives in a side table that Room does not know (it is created here, on first use, with `IF NOT EXISTS`), so it
 * needs no schema change. A migration that rebuilds the feature table drops the triggers; the next use puts them back.
 *
 * The trigger adds a layer's first count row with a plain insert guarded by `WHERE NOT EXISTS`, never `INSERT OR IGNORE`: rows
 * are saved with `INSERT OR REPLACE`, and SQLite applies the outer statement's REPLACE to inserts inside the trigger too,
 * which would reset the count to 0 on every save.
 */
object FeatureWrites {
  private val ready: MutableSet<FieldDatabase> = Collections.newSetFromMap(WeakHashMap())

  private fun install(sql: SupportSQLiteDatabase) {
    sql.execSQL(
      "CREATE TABLE IF NOT EXISTS feature_writes (collectionId TEXT NOT NULL, dataLayerId TEXT NOT NULL, layerKey TEXT NOT NULL, " +
        "n INTEGER NOT NULL, PRIMARY KEY (collectionId, dataLayerId, layerKey))",
    )
    for ((event, rows) in listOf("INSERT" to listOf("NEW"), "UPDATE" to listOf("NEW", "OLD"), "DELETE" to listOf("OLD"))) {
      val body = rows.joinToString(" ") { r ->
        "INSERT INTO feature_writes (collectionId, dataLayerId, layerKey, n) SELECT $r.collectionId, $r.dataLayerId, $r.layerKey, 0 " +
          "WHERE NOT EXISTS (SELECT 1 FROM feature_writes WHERE collectionId = $r.collectionId AND dataLayerId = $r.dataLayerId AND layerKey = $r.layerKey); " +
          "UPDATE feature_writes SET n = n + 1 WHERE collectionId = $r.collectionId AND dataLayerId = $r.dataLayerId AND layerKey = $r.layerKey;"
      }
      sql.execSQL("CREATE TRIGGER IF NOT EXISTS feature_writes_${event.lowercase()} AFTER $event ON feature BEGIN $body END")
    }
  }

  /** The number of writes to this layer so far (it only goes up). Blocking: call it off the main thread. */
  fun of(db: FieldDatabase, collectionId: String, dataLayerId: String, layerKey: String): Long {
    val helper = db.openHelper
    // Marked ready only once it is set up: a set-up that failed (a full disk, a read-only database) is tried again next time,
    // and meanwhile the answer is a number that is never the same twice, so whatever is built from the rows is rebuilt.
    val installed = synchronized(ready) {
      if (db in ready) true
      else runCatching { install(helper.writableDatabase) }.isSuccess.also { if (it) ready.add(db) }
    }
    if (!installed) return -System.nanoTime()
    helper.readableDatabase.query(
      "SELECT n FROM feature_writes WHERE collectionId = ? AND dataLayerId = ? AND layerKey = ?",
      arrayOf(collectionId, dataLayerId, layerKey),
    ).use { c -> return if (c.moveToFirst()) c.getLong(0) else 0L }
  }
}
