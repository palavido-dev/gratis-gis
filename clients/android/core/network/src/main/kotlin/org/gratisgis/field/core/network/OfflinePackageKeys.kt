// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.network

/**
 * An offline area can hold more than one package: the default streets
 * map and one per imagery basemap the owner chose. The device keeps
 * each in its own row, keyed by a synthetic area id so no database
 * change is needed: the streets package keeps the plain area id, an
 * imagery package is `areaId@@basemapId`.
 */
object OfflinePackageKeys {
  private const val SEP = "@@"

  fun key(areaId: String, basemapId: String?): String =
    if (basemapId.isNullOrEmpty()) areaId else "$areaId$SEP$basemapId"

  /** The portal's area id, with any basemap part removed. */
  fun areaOf(key: String): String = key.substringBefore(SEP)

  /** The basemap item id of an imagery package, or null for streets. */
  fun basemapOf(key: String): String? = key.substringAfter(SEP, "").ifEmpty { null }
}

/**
 * The list the Offline areas screen shows: every area, then each of its
 * imagery packages as a row of its own (named "Area, Basemap") so they
 * download, update and delete exactly like an area. The collection
 * download uses the plain list and fetches streets only; imagery is
 * chosen here, one basemap at a time, because it is large.
 */
fun List<OfflineAreaWithPackage>.withExtras(fallbackName: String): List<OfflineAreaWithPackage> = flatMap { entry ->
  listOf(entry) + entry.extras.map { extra ->
    val key = OfflinePackageKeys.key(entry.area.id, extra.basemapId)
    val name = "${entry.area.name} · ${extra.basemapName ?: fallbackName}"
    OfflineAreaWithPackage(
      area = entry.area.copy(id = key, name = name),
      current = extra.takeIf { it.status == "ready" },
      pending = extra.takeIf { it.status == "queued" || it.status == "building" },
      lastFailure = extra.takeIf { it.status == "failed" },
    )
  }
}
