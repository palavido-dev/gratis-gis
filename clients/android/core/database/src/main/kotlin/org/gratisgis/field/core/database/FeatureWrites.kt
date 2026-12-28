// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import androidx.room.InvalidationTracker
import java.util.WeakHashMap
import java.util.concurrent.atomic.AtomicLong

/**
 * A count of writes to the feature table, kept by watching the table itself, so it goes up for every write whoever makes it
 * (a sync, an edit that keeps a value the same length, a clear). Something built from the rows, like the pick list's index,
 * is current only while the count has not moved since it was built.
 */
object FeatureWrites {
  private val counters = WeakHashMap<FieldDatabase, AtomicLong>()

  @Synchronized
  fun of(db: FieldDatabase): Long {
    val counter = counters.getOrPut(db) {
      val c = AtomicLong(0)
      db.invalidationTracker.addObserver(object : InvalidationTracker.Observer("feature") {
        override fun onInvalidated(tables: Set<String>) {
          c.incrementAndGet()
        }
      })
      c
    }
    return counter.get()
  }
}
