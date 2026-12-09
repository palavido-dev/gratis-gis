// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import android.content.Context

/** A map view worth coming back to: centre, zoom and bearing. */
data class SavedView(val lat: Double, val lon: Double, val zoom: Double, val bearing: Double)

/** The widest view worth remembering: a map at whole-world zoom (never framed, or pinched out) is not a place. */
const val MINIMUM_USEFUL_ZOOM = 2.0

/** Whether [view] is a real place to reopen at: finite, on the globe, and zoomed in past the world view. */
internal fun isUsableView(view: SavedView): Boolean =
  view.lat.isFinite() && view.lon.isFinite() && view.zoom.isFinite() && view.bearing.isFinite() &&
    kotlin.math.abs(view.lat) <= 90 && kotlin.math.abs(view.lon) <= 180 && view.zoom >= MINIMUM_USEFUL_ZOOM

/**
 * Remembers where the person last had each collection's map, on this device, across restarts, so opening a
 * collection again shows that place; the first time (nothing kept) the map frames the collection's data.
 */
interface CameraMemory {
  fun saved(collectionId: String): SavedView?

  /** Ignores a view that is not usable (see [isUsableView]), so the start-up world view is never kept. */
  fun save(collectionId: String, view: SavedView)

  /** Forgets every collection's view, for sign-out. */
  fun clearAll()
}

class PrefsCameraMemory(context: Context) : CameraMemory {
  private val prefs = context.applicationContext.getSharedPreferences("gratisgis.field.camera", Context.MODE_PRIVATE)

  override fun saved(collectionId: String): SavedView? {
    val parts = prefs.getString(key(collectionId), null)?.split(',') ?: return null
    return decodeView(parts)
  }

  override fun save(collectionId: String, view: SavedView) {
    if (!isUsableView(view)) return
    prefs.edit().putString(key(collectionId), "${view.lat},${view.lon},${view.zoom},${view.bearing}").apply()
  }

  override fun clearAll() {
    prefs.edit().clear().apply()
  }

  private fun key(collectionId: String) = "c.$collectionId"
}

internal fun decodeView(parts: List<String>): SavedView? {
  if (parts.size != 4) return null
  val n = parts.map { it.toDoubleOrNull() ?: return null }
  return SavedView(n[0], n[1], n[2], n[3]).takeIf(::isUsableView)
}
