// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.FieldDatabase
import org.gratisgis.field.core.database.SharedPackages

/** What deleting one offline area would do: the bytes it frees, and the collections that still use the same file. */
data class DeleteImpact(val freedBytes: Long, val sharedWithTitles: List<String>)

/** What deleting an offline area does on the device. */
object OfflineAreaStore {

  /**
   * Rename the area on this device: its own package and any imagery package built for it
   * (`areaId@@basemapId`, named "area · basemap"), so the list reads right while offline.
   */
  suspend fun rename(db: FieldDatabase, collectionId: String, areaId: String, name: String) = withContext(Dispatchers.IO) {
    val prefix = "$areaId@@"
    for (pkg in db.offlinePackages().forCollection(collectionId)) {
      when {
        pkg.areaId == areaId -> db.offlinePackages().upsert(pkg.copy(areaName = name))
        pkg.areaId.startsWith(prefix) -> {
          val basemap = pkg.areaName.substringAfterLast(" · ", "")
          db.offlinePackages().upsert(pkg.copy(areaName = if (basemap.isEmpty()) name else "$name · $basemap"))
        }
      }
    }
  }

  /** Which other collections of this account use the same file as this row (their titles), for the delete confirmation. */
  suspend fun sharedWith(db: FieldDatabase, collectionId: String, areaId: String): List<String> = withContext(Dispatchers.IO) {
    val pkg = db.offlinePackages().forCollection(collectionId).firstOrNull { it.areaId == areaId } ?: return@withContext emptyList()
    val mine = db.collections().get(collectionId)
    SharedPackages.otherUsers(db, pkg).map { it.collectionId }.filter { it != collectionId }.distinct()
      .mapNotNull { id -> db.collections().get(id)?.takeIf { it.ownerUserId == mine?.ownerUserId && it.portal == mine?.portal }?.title }
  }

  /** For the delete confirmation: nothing is freed when another collection still uses the file. */
  suspend fun impact(db: FieldDatabase, collectionId: String, areaId: String): DeleteImpact = withContext(Dispatchers.IO) {
    val pkg = db.offlinePackages().forCollection(collectionId).firstOrNull { it.areaId == areaId }
      ?: return@withContext DeleteImpact(0L, emptyList())
    val others = sharedWith(db, collectionId, areaId)
    // Frees nothing while any other row, even another area of this collection, still names the file.
    val stillUsed = SharedPackages.otherUsers(db, pkg).isNotEmpty()
    when {
      others.isNotEmpty() -> DeleteImpact(0L, others)
      stillUsed -> DeleteImpact(0L, emptyList())
      else -> DeleteImpact(java.io.File(pkg.filePath).takeIf { it.isFile }?.length() ?: 0L, emptyList())
    }
  }

  suspend fun delete(db: FieldDatabase, collectionId: String, areaId: String): Long = withContext(Dispatchers.IO) {
    val pkg = db.offlinePackages().forCollection(collectionId).firstOrNull { it.areaId == areaId }
      ?: return@withContext 0L
    // Another collection may still use this file: the row goes, the file stays, and nothing is freed.
    db.offlinePackages().delete(collectionId, areaId)
    SharedPackages.releaseIfUnused(db, pkg.filePath)
  }

  /**
   * Take a shared map file off the phone for this account: only the rows of this account's collections go, and the
   * file is deleted only when no row at all still names it. Returns the bytes freed.
   */
  suspend fun removeFile(db: FieldDatabase, account: AccountScope, path: String): Long = withContext(Dispatchers.IO) {
    for (row in db.offlinePackages().byPath(path)) {
      val c = db.collections().get(row.collectionId) ?: continue
      if (account.ownsCollection(c)) db.offlinePackages().delete(row.collectionId, row.areaId)
    }
    SharedPackages.releaseIfUnused(db, path)
  }
}
