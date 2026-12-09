// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import android.content.Context

/**
 * Remembers which layers the user switched on or off, per collection, on this device. Only the layers the
 * user changed are stored, so a layer they never touched keeps following the web map's own default.
 */
interface LayerVisibilityStore {
  /** The user's choices for [collectionId], by layer id. Empty when they changed nothing. */
  fun overrides(collectionId: String): Map<String, Boolean>

  fun save(collectionId: String, overrides: Map<String, Boolean>)

  /** Forgets every collection's choices, for sign-out: the next person on this device starts from the defaults. */
  fun clearAll()
}

/** The starting state of a collection's layers: each layer's default, then the user's remembered choices on top. */
internal fun initialVisibility(defaults: Map<String, Boolean>, overrides: Map<String, Boolean>): Map<String, Boolean> =
  defaults.mapValues { (id, default) -> overrides[id] ?: default }

/** What to remember: only the layers whose current state differs from their default. */
internal fun visibilityOverrides(defaults: Map<String, Boolean>, current: Map<String, Boolean>): Map<String, Boolean> =
  current.filter { (id, shown) -> defaults[id]?.let { it != shown } == true }

class PrefsLayerVisibilityStore(context: Context) : LayerVisibilityStore {
  private val prefs = context.applicationContext.getSharedPreferences("gratisgis.field.layers", Context.MODE_PRIVATE)

  override fun overrides(collectionId: String): Map<String, Boolean> =
    prefs.getStringSet(key(collectionId), null).orEmpty().mapNotNull { entry ->
      val at = entry.lastIndexOf('=')
      if (at <= 0) null else entry.substring(0, at) to (entry.substring(at + 1) == "1")
    }.toMap()

  override fun save(collectionId: String, overrides: Map<String, Boolean>) {
    val edit = prefs.edit()
    if (overrides.isEmpty()) edit.remove(key(collectionId))
    else edit.putStringSet(key(collectionId), overrides.map { (id, on) -> "$id=${if (on) 1 else 0}" }.toSet())
    edit.apply()
  }

  override fun clearAll() {
    prefs.edit().clear().apply()
  }

  private fun key(collectionId: String) = "c.$collectionId"
}
