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
) {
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
): BasemapChoice {
  // A basemap the person picked in the layers sheet wins while online. Offline it cannot load.
  if (online && picked != null && picked.usable) return BasemapChoice.Online(picked)
  if (center != null) {
    packages.firstOrNull { it.contains(center) }?.let { return BasemapChoice.Offline(it) }
  }
  if (online && onlineBasemap != null && onlineBasemap.usable) return BasemapChoice.Online(onlineBasemap)
  return BasemapChoice.NoBasemapHere
}
