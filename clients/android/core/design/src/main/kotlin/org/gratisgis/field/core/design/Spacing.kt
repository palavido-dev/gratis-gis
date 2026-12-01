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

  /** Minimum touch target everywhere. Map controls are exactly this. */
  val touchTarget: Dp = 44.dp

  /** Commit buttons. */
  val commitButton: Dp = 52.dp

  /** The capture FAB. */
  val fab: Dp = 64.dp
}
