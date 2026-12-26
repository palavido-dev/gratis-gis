// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import org.gratisgis.field.core.database.CollectionBytes
import org.gratisgis.field.core.database.CollectionEntity
import java.util.Locale

/** What one collection holds on the device (design 1l). */
data class CollectionStorage(
  val collectionId: String,
  val title: String,
  /** Prepared basemap packages, each file counted in full even when another collection shares it. */
  val mapsBytes: Long,
  /** The part of [mapsBytes] in files another collection also uses. */
  val sharedMapsBytes: Long = 0,
  /** Cached features. */
  val dataBytes: Long,
  /** The collection item, layer schemas and bound forms. */
  val schemaBytes: Long,
  /** Edits and photos not yet sent. */
  val unsentBytes: Long,
) {
  /** This collection's own total. Collections that share a map each show it in full, so the rows can add up to more than the device total. */
  val totalBytes: Long get() = mapsBytes + dataBytes + schemaBytes + unsentBytes
}

/** One offline map file that more than one of this account's collections use. */
data class SharedMap(
  val path: String,
  val bytes: Long,
  val collectionTitles: List<String>,
  /** Another account's row on this phone still names the file, so removing it frees nothing. */
  val heldElsewhere: Boolean = false,
)

/** One offline map file as a collection holds it. Two rows with the same [path] are one file on the phone. */
data class PackageFile(val collectionId: String, val path: String, val bytes: Long)

/** Everything the device holds for this app, split the way the storage bar shows it. */
data class StorageReport(
  /** This account's collections, largest first. */
  val collections: List<CollectionStorage>,
  /** What other accounts' copies on this device hold; sizes only, never names. */
  val otherBytes: Long,
  /** Bytes the collections' rows count twice because they share a map file. Taken off the device total. */
  val sharedOverlapBytes: Long = 0,
  /** Map files that more than one collection uses, each counted once. */
  val sharedMapsBytes: Long = 0,
  /** The shared map files, largest first, for the Storage screen's list. */
  val sharedMaps: List<SharedMap> = emptyList(),
  /** Files nothing names, or null when they could not be counted. */
  val leftover: LeftoverReport? = null,
) {
  /** Maps on the device, each shared file once. */
  val mapsBytes: Long get() = collections.sumOf { it.mapsBytes } - sharedOverlapBytes
  val dataBytes: Long get() = collections.sumOf { it.dataBytes }
  val schemaBytes: Long get() = collections.sumOf { it.schemaBytes }
  val unsentBytes: Long get() = collections.sumOf { it.unsentBytes }
  val totalBytes: Long get() = mapsBytes + dataBytes + schemaBytes + unsentBytes + otherBytes

  /** The bar: offline maps, then data (features, schema), then unsent work. Shares of the total, each 0 to 1. */
  val barShares: List<Float>
    get() {
      val total = totalBytes
      if (total <= 0) return listOf(0f, 0f, 0f, 0f)
      fun share(b: Long) = b.toFloat() / total
      return listOf(share(mapsBytes), share(dataBytes + schemaBytes), share(unsentBytes), share(otherBytes))
    }
}

object StorageModel {

  /**
   * Put the database's per-collection sums together. [owned] is the
   * signed-in account's cached collections; a row for any other
   * collection id counts toward [StorageReport.otherBytes], so the
   * total is the device's without naming what another account has.
   */
  fun build(
    owned: List<CollectionEntity>,
    packages: List<CollectionBytes>,
    features: List<CollectionBytes>,
    schema: List<CollectionBytes>,
    queued: List<CollectionBytes>,
    blobs: List<CollectionBytes>,
    packageFiles: List<PackageFile> = emptyList(),
  ): StorageReport {
    fun Map<String, Long>.of(id: String) = this[id] ?: 0L
    fun List<CollectionBytes>.byId(): Map<String, Long> = groupBy { it.collectionId }.mapValues { (_, v) -> v.sumOf { it.bytes } }
    val ids = owned.map { it.id }.toSet()
    // With the file list known, maps are summed from it so a file shared by two collections is seen as one.
    // Sharing is worked out over this account's collections only: another account's files never share with ours.
    val ownedFiles = packageFiles.filter { it.collectionId in ids }
    val foreignPaths = packageFiles.filter { it.collectionId !in ids }.map { it.path }.toSet()
    val foreignMapBytes = packageFiles.filter { it.collectionId !in ids }.distinctBy { it.path }.sumOf { it.bytes }
    val users = ownedFiles.groupBy { it.path }.mapValues { (_, rows) -> rows.map { it.collectionId }.distinct().size }
    val maps = if (packageFiles.isEmpty()) packages.byId()
    else ownedFiles.groupBy { it.collectionId }.mapValues { (_, rows) -> rows.distinctBy { it.path }.sumOf { it.bytes } }
    val sharedByCollection = ownedFiles.filter { (users[it.path] ?: 1) > 1 }
      .groupBy { it.collectionId }.mapValues { (_, rows) -> rows.distinctBy { it.path }.sumOf { it.bytes } }
    val overlap = ownedFiles.distinctBy { it.path }.sumOf { f -> f.bytes * ((users[f.path] ?: 1) - 1) }
    val data = features.byId()
    val sch = schema.byId()
    val unsent = (queued + blobs).byId()
    val rows = owned.map { c ->
      CollectionStorage(c.id, c.title, maps.of(c.id), sharedByCollection.of(c.id), data.of(c.id), sch.of(c.id), unsent.of(c.id))
    }.sortedWith(compareByDescending<CollectionStorage> { it.totalBytes }.thenBy { it.title.lowercase() })
    val otherMaps = if (packageFiles.isEmpty()) maps.filterKeys { it !in ids }.values.sum() else foreignMapBytes
    val other = otherMaps + listOf(data, sch, unsent).sumOf { m -> m.filterKeys { it !in ids }.values.sum() }
    val sharedFiles = ownedFiles.filter { (users[it.path] ?: 1) > 1 }.distinctBy { it.path }.sumOf { it.bytes }
    val titles = owned.associate { it.id to it.title }
    val sharedList = ownedFiles.filter { (users[it.path] ?: 1) > 1 }.groupBy { it.path }.map { (path, files) ->
      SharedMap(path, files.first().bytes, files.map { titles[it.collectionId] ?: it.collectionId }.distinct().sorted(), path in foreignPaths)
    }.sortedByDescending { it.bytes }
    return StorageReport(rows, other, overlap, sharedFiles, sharedList)
  }

  /** 1.5 MB, 312 KB, 12 B. Binary units, the way Android's own storage screen counts. */
  fun formatBytes(bytes: Long, locale: Locale = Locale.getDefault()): String {
    val b = bytes.coerceAtLeast(0)
    return when {
      b < 1024 -> "$b B"
      b < 1024L * 1024 -> String.format(locale, "%.0f KB", b / 1024.0)
      b < 1024L * 1024 * 1024 -> String.format(locale, "%.1f MB", b / (1024.0 * 1024))
      else -> String.format(locale, "%.2f GB", b / (1024.0 * 1024 * 1024))
    }
  }
}
