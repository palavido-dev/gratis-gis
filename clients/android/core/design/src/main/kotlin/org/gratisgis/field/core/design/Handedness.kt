// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.compose.runtime.compositionLocalOf
import androidx.compose.ui.Alignment
import org.gratisgis.field.core.design.Spacing.s24
import androidx.compose.ui.unit.Dp

/**
 * Which hand holds the phone. Right is the default; Left mirrors the thumb
 * stack (Layers, Locate, Add) to the bottom left, as the PWA's left-handed
 * switch does. It never mirrors text direction.
 */
enum class Handedness {
  Right,
  Left;

  /** The bottom corner the thumb stack sits in. */
  val stackCorner: Alignment get() = if (this == Right) Alignment.BottomEnd else Alignment.BottomStart

  /** The corner opposite the stack, where the map's scale, logo and attribution go. */
  val ornamentCorner: Alignment get() = if (this == Right) Alignment.BottomStart else Alignment.BottomEnd

  companion object {
    fun of(leftHanded: Boolean): Handedness = if (leftHanded) Left else Right
  }
}

/** The hand in use, read by the map's controls and the Add button so they land on the same side. */
val LocalHandedness = compositionLocalOf { Handedness.Right }

/** Distance of the Add button from the bottom of the map area (above the navigation bar). */
val ThumbStackBottom: Dp = s24
