// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp

/** The spacing scale from the design tokens: 4, 8, 12, 16, 24, 32, 48, 64. No freelance values. */
object Spacing {
  val s4: Dp = 4.dp
  val s8: Dp = 8.dp
  val s12: Dp = 12.dp
  val s16: Dp = 16.dp
  val s24: Dp = 24.dp
  val s32: Dp = 32.dp
  val s48: Dp = 48.dp
  val s64: Dp = 64.dp

  /** Screen gutter. */
  val gutter: Dp = 16.dp

  /** Space between neighbouring tap targets, so a gloved thumb does not hit the wrong one. */
  val tapGap: Dp = 8.dp

  /** Minimum touch target everywhere (Android's own guidance). */
  val touchTarget: Dp = 48.dp

  /** The actions used on every record: Submit, Next, Add Point, steppers, buttons in a sheet. */
  val commitButton: Dp = 56.dp

  /** The Add button on the map, as in the PWA (a 56px circle with a white ring). */
  val fab: Dp = 56.dp

  /** Map controls (zoom, compass, search) and the thumb stack's round buttons: as big as the Add button, for gloves and one hand. */
  val mapControl: Dp = 56.dp
}
