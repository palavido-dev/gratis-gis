// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

/** The streaming spacing a person last chose on this device. Distance and time both null is never stored. */
data class SavedSpacing(val distanceM: Double?, val intervalMs: Long?, val feet: Boolean?)

/** Keeps the streaming spacing across app restarts, so a field worker sets it once. */
interface StreamSpacingStore {
  fun load(): SavedSpacing?

  fun save(spacing: SavedSpacing)

  object None : StreamSpacingStore {
    override fun load(): SavedSpacing? = null

    override fun save(spacing: SavedSpacing) = Unit
  }
}
