// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import org.gratisgis.field.core.database.FieldDatabase
import java.io.File

/** One file found in the app's photo or offline-map folders. */
/** [modifiedMs] is null when the file's time could not be read: such a file is unknown, never "very old". */
data class DiskFile(val path: String, val bytes: Long, val modifiedMs: Long?)

/** How many files nothing names, and how much room they take. Report only: nothing here deletes anything. */
data class LeftoverReport(val count: Int, val bytes: Long)

/**
 * Counts files that no record names, so a person (and a support person) can see whether they exist at all and how big they
 * are. This is step one of the leftover-files plan: it looks and reports, and has no code that removes a file.
 *
 * A file counts only if all of these hold, and any doubt means it does not count:
 * - no photo row and no offline-map row names its path;
 * - for a photo, its id appears in no kept edit, draft or queued row (a kept edit that names the file still owns it);
 * - it is old enough that it cannot belong to a capture or download in progress: 7 days, or 1 day for a `.part` file
 *   (a file whose time cannot be read is not counted).
 *
 * When any part of the database cannot be read, or the task is cancelled, nothing is counted: a failed read gives null ("not
 * checked"), never a smaller number, and a cancellation is passed on.
 */
object LeftoverFiles {
  const val OLD_MS = 7L * 24 * 60 * 60 * 1000
  const val OLD_PART_MS = 24L * 60 * 60 * 1000

  /**
   * Pure part, for tests. [photos] and [packages] are the files on disk; [namedPaths] the paths rows name; [texts] every
   * kept edit, draft and queued row's text.
   */
  fun count(
    photos: List<DiskFile>,
    packages: List<DiskFile>,
    namedPaths: Set<String>,
    texts: List<String>,
    nowMs: Long,
  ): LeftoverReport {
    var n = 0
    var bytes = 0L
    for (f in photos) {
      val modified = f.modifiedMs ?: continue
      if (nowMs - modified < OLD_MS) continue
      if (f.path in namedPaths) continue
      val id = File(f.path).nameWithoutExtension
      if (id.isEmpty() || texts.any { it.contains(id) }) continue
      n++; bytes += f.bytes
    }
    for (f in packages) {
      val modified = f.modifiedMs ?: continue
      val limit = if (f.path.endsWith(".part")) OLD_PART_MS else OLD_MS
      if (nowMs - modified < limit) continue
      if (f.path in namedPaths) continue
      n++; bytes += f.bytes
    }
    return LeftoverReport(n, bytes)
  }

  /** What the database says owns a file: the paths rows name, and every text that can name a file by id. */
  class Owners(val namedPaths: Set<String>, val texts: List<String>)

  /** Reads the owners from the database: photo rows, offline map rows, kept edits, drafts and queued rows. */
  suspend fun ownersOf(db: FieldDatabase): Owners {
    val named = (db.blobs().all().map { it.filePath } + db.offlinePackages().all().map { it.filePath }).map { canonical(it) }.toSet()
    return Owners(named, db.forms().keptEditTexts() + db.drafts().allTexts() + db.queue().allTexts())
  }

  /** Looks at the folders and the database. Null when anything could not be read. */
  suspend fun scan(db: FieldDatabase, blobsRoot: File, packagesRoot: File, nowMs: Long = System.currentTimeMillis()): LeftoverReport? =
    scanWith({ ownersOf(db) }, blobsRoot, packagesRoot, nowMs)

  /** [scan] with the owners read by [owners], so a failing read can be tested without a database. */
  suspend fun scanWith(owners: suspend () -> Owners, blobsRoot: File, packagesRoot: File, nowMs: Long): LeftoverReport? =
    try {
      val read = owners()
      val photos = list(blobsRoot) ?: return null
      val packages = list(packagesRoot) ?: return null
      count(photos, packages, read.namedPaths, read.texts, nowMs)
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (e: Exception) {
      null
    }

  /** Every file below [root] with its canonical path. A folder that does not exist is empty; one that cannot be listed is null. */
  private fun list(root: File): List<DiskFile>? {
    if (!root.exists()) return emptyList()
    val out = mutableListOf<DiskFile>()
    val all = root.walkTopDown().onFail { _, _ -> throw java.io.IOException("cannot list") }
    return try {
      for (f in all) if (f.isFile) out += DiskFile(canonical(f.path), f.length(), f.lastModified().takeIf { it > 0L })
      out
    } catch (e: java.io.IOException) {
      null
    }
  }

  private fun canonical(path: String): String = try { File(path).canonicalPath } catch (e: java.io.IOException) { path }
}
