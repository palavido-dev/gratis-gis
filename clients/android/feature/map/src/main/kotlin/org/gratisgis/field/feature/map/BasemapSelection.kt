// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

/** A WGS84 position. */
data class LatLon(val lat: Double, val lon: Double)

/**
 * One prepared offline basemap on the device and the box it covers.
 * [bbox] is west, south, east, north, as the offline area declares it.
 */
data class PackageExtent(
  val areaId: String,
  val areaName: String,
  val filePath: String,
  val bbox: List<Double>,
  val minZoom: Int,
  val maxZoom: Int,
  /** The basemap item this was built from; null is the default streets map (vector tiles). */
  val basemapId: String? = null,
  val basemapName: String? = null,
) {
  /** Imagery packages hold raster tiles; the streets package holds vector tiles. */
  val isRaster: Boolean get() = basemapId != null

  fun contains(p: LatLon): Boolean =
    bbox.size == 4 && p.lon >= bbox[0] && p.lon <= bbox[2] && p.lat >= bbox[1] && p.lat <= bbox[3]
}

/**
 * The web map's basemap, reduced to what the map needs: a raster tile
 * template or a style document URL. Keyed basemaps arrive already
 * resolved (the server fills the key in), never as a template.
 */
data class OnlineBasemap(
  val tileUrl: String? = null,
  val styleUrl: String? = null,
  val attribution: String? = null,
  /**
   * Deepest zoom level the raster imagery holds, when the portal says (`imageryMaxZoom`). Set as the source's
   * max zoom so the map stretches the last level when zoomed further in, instead of asking for tiles that do not
   * exist and drawing nothing. Null from an older portal: the source then has no limit, as before.
   */
  val maxZoom: Int? = null,
) {
  val usable: Boolean get() = !tileUrl.isNullOrBlank() || !styleUrl.isNullOrBlank()
}

/** One basemap the portal offers, as the picker lists it. */
data class BasemapOption(val id: String, val label: String, val basemap: OnlineBasemap)

/** What the map draws underneath the layers right now. */
sealed interface BasemapChoice {
  data class Online(val basemap: OnlineBasemap) : BasemapChoice
  data class Offline(val pkg: PackageExtent) : BasemapChoice

  /** Offline (or no usable online basemap) and nothing prepared covers the view. */
  data object NoBasemapHere : BasemapChoice
}

/**
 * Which basemap to draw. Rules, in order:
 *
 * 0. One the person picked in the layers sheet, while online.
 * 1. A prepared package whose box holds the view centre wins, online or
 *    not. It is the one that keeps working when the signal drops.
 * 2. Otherwise, online, the web map's own basemap.
 * 3. Otherwise there is no basemap here: the layers still draw over a
 *    plain background and the screen says so.
 *
 * [packages] must only list packages whose file is on disk.
 */
fun chooseBasemap(
  online: Boolean,
  packages: List<PackageExtent>,
  center: LatLon?,
  onlineBasemap: OnlineBasemap?,
  picked: OnlineBasemap? = null,
  offlinePickedBasemapId: String? = null,
): BasemapChoice {
  // A basemap the person picked in the layers sheet wins while online. Offline it cannot load.
  if (online && picked != null && picked.usable) return BasemapChoice.Online(picked)
  if (center != null) {
    val here = packages.filter { it.contains(center) }
    // An imagery package the person picked, then the streets package, then any other.
    here.firstOrNull { offlinePickedBasemapId != null && it.basemapId == offlinePickedBasemapId }
      ?.let { return BasemapChoice.Offline(it) }
    (here.firstOrNull { !it.isRaster } ?: here.firstOrNull())?.let { return BasemapChoice.Offline(it) }
  }
  if (online && onlineBasemap != null && onlineBasemap.usable) return BasemapChoice.Online(onlineBasemap)
  return BasemapChoice.NoBasemapHere
}

/**
 * What the Basemaps tab offers while offline: the offline maps that
 * cover the view centre, streets first, then imagery by name. Each is
 * selectable; the tab greys out the online basemaps that are not here.
 */
fun offlineBasemapsAt(packages: List<PackageExtent>, center: LatLon?): List<PackageExtent> {
  if (center == null) return emptyList()
  return packages.filter { it.contains(center) }
    .sortedWith(compareBy({ it.isRaster }, { (it.basemapName ?: it.areaName).lowercase() }))
}
