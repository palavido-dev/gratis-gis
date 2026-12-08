// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import java.io.File

/**
 * Whether the stored package for an area is already `packageId` with its
 * file in place. One rule for the downloader and the Offline areas screen.
 * [fileExists] is injectable so a test needs no real file.
 */
fun isPackageCurrent(
  stored: OfflinePackageEntity?,
  packageId: String,
  fileExists: (String) -> Boolean = { File(it).isFile },
): Boolean = stored != null && stored.packageId == packageId && fileExists(stored.filePath)
