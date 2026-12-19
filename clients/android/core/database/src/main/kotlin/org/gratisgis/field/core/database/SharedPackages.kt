// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.database

import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.time.Duration
import java.time.Instant

/** What a PMTiles file covers, read from its 127-byte header. */
data class PackageCoverage(
  /** `[west, south, east, north]` in degrees. */
  val bbox: List<Double>,
  val minZoom: Int,
  val maxZoom: Int,
)

/**
 * Offline basemap files shared between collections. Two rows of
 * `offline_package` may name one file: the file is deleted only when
 * the last row lets go of it. Whether an existing file can stand in
 * for a request is decided from the file's own header (box and zoom
 * range), the basemap id in the row key, and how old the download is,
 * so no database change is needed. See plan/shared-offline-basemaps-design.md.
 */
object SharedPackages {
  /** A file older than this is replaced by a fresh download (Matt, Dec 19). */
  val MAX_AGE: Duration = Duration.ofDays(90)

  private const val HEADER_BYTES = 127
  private const val EPS = 1e-6

  /** The header of a v3 PMTiles file, or null when the file is missing, short or not PMTiles. */
  fun readCoverage(file: File): PackageCoverage? = runCatching {
    if (!file.isFile || file.length() < HEADER_BYTES) return null
    val bytes = ByteArray(HEADER_BYTES)
    RandomAccessFile(file, "r").use { it.readFully(bytes) }
    if (String(bytes, 0, 7, Charsets.US_ASCII) != "PMTiles" || bytes[7].toInt() != 3) return null
    val buf = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
    val minZoom = bytes[100].toInt() and 0xff
    val maxZoom = bytes[101].toInt() and 0xff
    fun e7(at: Int) = buf.getInt(at) / 1e7
    PackageCoverage(listOf(e7(102), e7(106), e7(110), e7(114)), minZoom, maxZoom)
  }.getOrNull()

  /** True when [have] contains a request for [bbox] at zooms [minZoom]..[maxZoom]. */
  fun covers(have: PackageCoverage, bbox: List<Double>, minZoom: Int, maxZoom: Int): Boolean =
    bbox.size == 4 && have.bbox.size == 4 &&
      have.bbox[0] <= bbox[0] + EPS && have.bbox[1] <= bbox[1] + EPS &&
      have.bbox[2] >= bbox[2] - EPS && have.bbox[3] >= bbox[3] - EPS &&
      have.minZoom <= minZoom && have.maxZoom >= maxZoom

  /** Fresh enough to reuse: downloaded 90 days ago or less. An unreadable stamp is not fresh. */
  fun isFresh(downloadedAt: String, now: Instant): Boolean {
    val at = runCatching { Instant.parse(downloadedAt) }.getOrNull() ?: return false
    return !at.isBefore(now.minus(MAX_AGE))
  }

  /** Same basemap: both streets (no `@@` part) or both the same imagery id. */
  fun sameBasemap(areaIdA: String, areaIdB: String): Boolean = basemapOf(areaIdA) == basemapOf(areaIdB)

  private fun basemapOf(key: String): String? = key.substringAfter("@@", "").ifEmpty { null }

  /**
   * A stored row whose file can stand in for the request, or null. Only
   * rows of the same account and portal count, never the row being
   * replaced, and the freshest match wins.
   */
  suspend fun findReusable(
    db: FieldDatabase,
    collectionId: String,
    areaId: String,
    bbox: List<Double>,
    minZoom: Int,
    maxZoom: Int,
    now: Instant = Instant.now(),
    readCoverage: (File) -> PackageCoverage? = SharedPackages::readCoverage,
  ): OfflinePackageEntity? {
    val mine = db.collections().get(collectionId) ?: return null
    val owner = mine.ownerUserId ?: return null
    val portal = mine.portal ?: return null
    var best: OfflinePackageEntity? = null
    for (row in db.offlinePackages().all()) {
      if (row.collectionId == collectionId && row.areaId == areaId) continue
      if (!sameBasemap(row.areaId, areaId) || !isFresh(row.downloadedAt, now)) continue
      val c = db.collections().get(row.collectionId) ?: continue
      if (c.ownerUserId != owner || c.portal != portal) continue
      val have = readCoverage(File(row.filePath)) ?: continue
      if (!covers(have, bbox, minZoom, maxZoom)) continue
      if (best == null || row.downloadedAt > best.downloadedAt) best = row
    }
    return best
  }

  /** Other rows (any collection, any area) that name the same file as [row]. */
  suspend fun otherUsers(db: FieldDatabase, row: OfflinePackageEntity): List<OfflinePackageEntity> =
    db.offlinePackages().byPath(row.filePath)
      .filterNot { it.collectionId == row.collectionId && it.areaId == row.areaId }

  /** Deletes [path] (and its half-finished sibling) unless a row still names it. Returns the bytes freed. */
  suspend fun releaseIfUnused(db: FieldDatabase, path: String): Long {
    if (db.offlinePackages().byPath(path).isNotEmpty()) return 0L
    val file = File(path)
    val freed = if (file.isFile) file.length() else 0L
    file.delete()
    File(file.parentFile, "${file.name}.part").delete()
    return freed
  }

  /**
   * After [fresh] arrived: any other row of the same account and
   * basemap whose file lies wholly inside the new one now points at the
   * new file, and the files nobody names any more are deleted.
   * Returns the bytes freed.
   */
  suspend fun mergeSmallerInto(
    db: FieldDatabase,
    fresh: OfflinePackageEntity,
    now: Instant = Instant.now(),
    readCoverage: (File) -> PackageCoverage? = SharedPackages::readCoverage,
  ): Long {
    val big = readCoverage(File(fresh.filePath)) ?: return 0L
    val mine = db.collections().get(fresh.collectionId) ?: return 0L
    val owner = mine.ownerUserId ?: return 0L
    val portal = mine.portal ?: return 0L
    var freed = 0L
    for (row in db.offlinePackages().all()) {
      if (row.filePath == fresh.filePath) continue
      if (!sameBasemap(row.areaId, fresh.areaId)) continue
      val c = db.collections().get(row.collectionId) ?: continue
      if (c.ownerUserId != owner || c.portal != portal) continue
      val small = readCoverage(File(row.filePath)) ?: continue
      if (!covers(big, small.bbox, small.minZoom, small.maxZoom)) continue
      // Only fold in a file the new one improves on: never move a row from a fresher file to an older one.
      if (!isFresh(fresh.downloadedAt, now) || fresh.downloadedAt < row.downloadedAt) continue
      db.offlinePackages().upsert(
        row.copy(filePath = fresh.filePath, sizeBytes = fresh.sizeBytes, downloadedAt = fresh.downloadedAt),
      )
      freed += releaseIfUnused(db, row.filePath)
    }
    return freed
  }
}
