// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import org.gratisgis.field.core.database.isPackageCurrent
import org.gratisgis.field.core.database.OfflinePackageEntity
import org.gratisgis.field.core.network.OfflineAreaWithPackage
import org.gratisgis.field.feature.sync.PersonalAreaBuild
import org.gratisgis.field.feature.sync.progress
import java.io.File

/** Where one offline area stands on this device. */
enum class AreaState {
  /** On the device and the same build the portal serves. */
  Ready,

  /** On the device, and the portal has a newer build. */
  UpdateAvailable,

  /** The portal has a ready package; the device has none. */
  NotDownloaded,

  /** The portal is still building the package. */
  Preparing,

  /** The portal could not build the package. */
  Failed,

  /** On the device, but the portal no longer lists the area. */
  OnDeviceOnly,
}

/** One card of the offline areas list (design 1c). */
data class AreaRow(
  val areaId: String,
  val name: String,
  val state: AreaState,
  /** What the file takes on the device, or what the portal says the download is. */
  val sizeBytes: Long?,
  val minZoom: Int?,
  val maxZoom: Int?,
  /** ISO time the device's copy was downloaded; null when it has none. */
  val downloadedAt: String?,
  /** The portal's reason, when the build failed. */
  val failure: String?,
  /** While the portal prepares the area: percent done, or null when it cannot say yet. */
  val prepPercent: Int? = null,
) {
  val onDevice: Boolean get() = state == AreaState.Ready || state == AreaState.UpdateAvailable || state == AreaState.OnDeviceOnly
  val canDownload: Boolean get() = state == AreaState.NotDownloaded
  val canUpdate: Boolean get() = state == AreaState.UpdateAvailable
  val canDelete: Boolean get() = onDevice

  /** Only an area the person chose on their own phone (`u-...`, not an imagery row) can be renamed. */
  val canRename: Boolean get() = areaId.startsWith("u-") && !areaId.contains("@@")
}

/** What the screen shows when it cannot ask the portal. */
object OfflineAreasModel {

  /**
   * The cards, by area name. [server] is the portal's list, or null when
   * the portal could not be asked (offline, signed out): then the
   * device's own packages are listed as they are, with no claim about
   * whether a newer build exists. [stored] is what Room holds for the
   * collection; a row whose file is gone counts as not on the device.
   */
  fun rows(
    server: List<OfflineAreaWithPackage>?,
    stored: List<OfflinePackageEntity>,
    fileExists: (String) -> Boolean = { File(it).isFile },
  ): List<AreaRow> {
    val local = stored.filter { fileExists(it.filePath) }.associateBy { it.areaId }
    if (server == null) {
      return local.values.map { pkg -> onDevice(pkg, AreaState.Ready, null) }.sortedBy { it.name.lowercase() }
    }
    val out = ArrayList<AreaRow>()
    for (entry in server) {
      val pkg = local[entry.area.id]
      val ready = entry.current?.takeIf { it.status == "ready" }
      out += when {
        pkg != null -> onDevice(
          pkg,
          if (ready != null && !isPackageCurrent(pkg, ready.id, fileExists)) AreaState.UpdateAvailable else AreaState.Ready,
          entry,
        )
        ready != null -> AreaRow(
          areaId = entry.area.id,
          name = entry.area.name,
          state = AreaState.NotDownloaded,
          sizeBytes = ready.sizeBytes,
          minZoom = entry.area.minZoom,
          maxZoom = entry.area.maxZoom,
          downloadedAt = null,
          failure = null,
        )
        // Nothing usable on the portal yet: still being built, or the last build failed.
        entry.pending == null && entry.lastFailure != null -> AreaRow(
          areaId = entry.area.id,
          name = entry.area.name,
          state = AreaState.Failed,
          sizeBytes = null,
          minZoom = entry.area.minZoom,
          maxZoom = entry.area.maxZoom,
          downloadedAt = null,
          failure = entry.lastFailure?.error,
        )
        else -> AreaRow(
          areaId = entry.area.id,
          name = entry.area.name,
          state = AreaState.Preparing,
          sizeBytes = null,
          minZoom = entry.area.minZoom,
          maxZoom = entry.area.maxZoom,
          downloadedAt = null,
          failure = null,
          prepPercent = PersonalAreaBuild.progress(listOf(entry), 0L)?.percent,
        )
      }
    }
    val listed = server.map { it.area.id }.toSet()
    for (pkg in local.values) {
      if (pkg.areaId !in listed) out += onDevice(pkg, AreaState.OnDeviceOnly, null)
    }
    return out.sortedBy { it.name.lowercase() }
  }

  private fun onDevice(pkg: OfflinePackageEntity, state: AreaState, entry: OfflineAreaWithPackage?) = AreaRow(
    areaId = pkg.areaId,
    name = entry?.area?.name ?: pkg.areaName,
    state = state,
    sizeBytes = pkg.sizeBytes,
    minZoom = entry?.area?.minZoom,
    maxZoom = entry?.area?.maxZoom,
    downloadedAt = pkg.downloadedAt,
    failure = null,
  )

  /** The share of a package download that has arrived, 0 to 100, or null when the size is unknown. */
  fun percent(received: Long, total: Long?): Int? =
    if (total == null || total <= 0) null else ((received.coerceIn(0, total) * 100) / total).toInt()
}
