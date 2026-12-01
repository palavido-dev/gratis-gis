// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.compose.material3.ColorScheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color

/**
 * The Contour palette, resolved to sRGB from the HSL variables in
 * apps/portal-web/src/app/globals.css (`:root` and `.dark`). The CSS
 * file is the source of truth; the design handoff README says so. If
 * the web tokens move, change these with them.
 */
@Immutable
data class ContourColors(
  val surface0: Color,
  val surface1: Color,
  val surface2: Color,
  val ink: Color,
  val muted: Color,
  val accent: Color,
  val accentInk: Color,
  val success: Color,
  val warn: Color,
  val danger: Color,
  val info: Color,
  val border: Color,
  /** The mark's umber contour. */
  val contour: Color,
  /** The mark's inner index contour. */
  val index: Color,
)

internal val LightContour = ContourColors(
  surface0 = Color(0xFFF6F7F9),
  surface1 = Color(0xFFFFFFFF),
  surface2 = Color(0xFFEEEFF2),
  ink = Color(0xFF161D27),
  muted = Color(0xFF49505A),
  accent = Color(0xFF0B6F6A),
  accentInk = Color(0xFFFFFFFF),
  success = Color(0xFF20654B),
  warn = Color(0xFF915612),
  danger = Color(0xFF9F232D),
  info = Color(0xFF185C81),
  border = Color(0xFFCCD0D7),
  contour = Color(0xFF8A5E38),
  index = Color(0xFF36404E),
)

internal val DarkContour = ContourColors(
  surface0 = Color(0xFF0F1114),
  surface1 = Color(0xFF16191D),
  surface2 = Color(0xFF202327),
  ink = Color(0xFFECF0F3),
  muted = Color(0xFFAFB6C0),
  accent = Color(0xFF7ED3CC),
  accentInk = Color(0xFF14181F),
  success = Color(0xFF79C3A5),
  warn = Color(0xFFE7B15F),
  danger = Color(0xFFE28389),
  info = Color(0xFF79BDE2),
  border = Color(0xFF34373D),
  contour = Color(0xFFD1B594),
  index = Color(0xFFC3CBD5),
)

internal fun ContourColors.toLightScheme(): ColorScheme = lightColorScheme(
  primary = accent,
  onPrimary = accentInk,
  secondary = index,
  onSecondary = surface1,
  background = surface0,
  onBackground = ink,
  surface = surface1,
  onSurface = ink,
  surfaceVariant = surface2,
  onSurfaceVariant = muted,
  surfaceContainer = surface1,
  surfaceContainerLow = surface0,
  surfaceContainerHigh = surface2,
  outline = border,
  outlineVariant = border,
  error = danger,
  onError = Color.White,
)

internal fun ContourColors.toDarkScheme(): ColorScheme = darkColorScheme(
  primary = accent,
  onPrimary = accentInk,
  secondary = index,
  onSecondary = surface0,
  background = surface0,
  onBackground = ink,
  surface = surface1,
  onSurface = ink,
  surfaceVariant = surface2,
  onSurfaceVariant = muted,
  surfaceContainer = surface1,
  surfaceContainerLow = surface0,
  surfaceContainerHigh = surface2,
  outline = border,
  outlineVariant = border,
  error = danger,
  onError = accentInk,
)
