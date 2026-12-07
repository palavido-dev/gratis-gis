// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.gratisgis.field.core.database.FieldDatabase
import java.io.File

/** What deleting an offline area does on the device. */
object OfflineAreaStore {

  /**
   * Remove one area's basemap package: its file, any half-finished
   * download beside it, and its row. The map falls back to the online
   * basemap (or none) the next time it looks. Returns the bytes freed.
   */
  suspend fun delete(db: FieldDatabase, collectionId: String, areaId: String): Long = withContext(Dispatchers.IO) {
    val pkg = db.offlinePackages().forCollection(collectionId).firstOrNull { it.areaId == areaId }
      ?: return@withContext 0L
    val file = File(pkg.filePath)
    val freed = if (file.isFile) file.length() else 0L
    file.delete()
    File(file.parentFile, "${file.name}.part").delete()
    db.offlinePackages().delete(collectionId, areaId)
    freed
  }
}
