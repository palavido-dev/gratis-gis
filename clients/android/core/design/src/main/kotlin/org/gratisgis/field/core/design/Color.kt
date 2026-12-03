// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.compose.material3.ColorScheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Immutable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.compositeOver

/**
 * The field palette. Neutrals and accent are the PWA's `.field-theme`
 * (apps/portal-web/src/app/globals.css): grey with no blue cast, pure
 * black behind dark content, one saturated teal for everything
 * tappable. Status colours are the portal's root tokens, which the
 * field theme does not override, so web and app agree. Two deliberate
 * differences from the PWA, both for sunlight (plan/android-ui-redesign-plan.md,
 * section 6.1): secondary text is darker, and borders are a step
 * stronger. Contrast ratios are asserted in ContrastTest.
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
  /** Opacity of a status colour laid over a surface as a chip or banner fill. */
  val tintAlpha: Float,
)

internal val LightContour = ContourColors(
  surface0 = Color(0xFFF2F2F7),
  surface1 = Color(0xFFFFFFFF),
  surface2 = Color(0xFFE5E5EA),
  ink = Color(0xFF000000),
  muted = Color(0xFF55555C),
  accent = Color(0xFF0B7A71),
  accentInk = Color(0xFFFFFFFF),
  success = Color(0xFF20654B),
  warn = Color(0xFF915612),
  danger = Color(0xFF9F232D),
  info = Color(0xFF185C81),
  border = Color(0xFFC6C6C8),
  contour = Color(0xFF8A5E38),
  index = Color(0xFF36404E),
  tintAlpha = 0.12f,
)

internal val DarkContour = ContourColors(
  surface0 = Color(0xFF000000),
  surface1 = Color(0xFF1C1C1E),
  surface2 = Color(0xFF2C2C2E),
  ink = Color(0xFFFFFFFF),
  muted = Color(0xFFA1A1A8),
  accent = Color(0xFF14B8A6),
  accentInk = Color(0xFF000000),
  success = Color(0xFF79C3A5),
  warn = Color(0xFFE7B15F),
  danger = Color(0xFFE28389),
  info = Color(0xFF79BDE2),
  border = Color(0xFF38383A),
  contour = Color(0xFFD1B594),
  index = Color(0xFFC3CBD5),
  tintAlpha = 0.15f,
)

/** [fg] at [alpha] laid over [bg], as one opaque colour. */
internal fun tintOver(fg: Color, bg: Color, alpha: Float): Color = fg.copy(alpha = alpha).compositeOver(bg)

/**
 * Every Material 3 colour role is set, so no stock component falls back
 * to the baseline purple. Containers are neutral or a status tint;
 * elevation is a shadow and a border, never a tint (surfaceTint is clear).
 */
internal fun ContourColors.toLightScheme(): ColorScheme = lightColorScheme(
  primary = accent,
  onPrimary = accentInk,
  primaryContainer = tintOver(accent, surface1, tintAlpha),
  onPrimaryContainer = ink,
  inversePrimary = DarkContour.accent,
  secondary = index,
  onSecondary = surface1,
  secondaryContainer = surface2,
  onSecondaryContainer = ink,
  tertiary = info,
  onTertiary = Color.White,
  tertiaryContainer = tintOver(info, surface1, tintAlpha),
  onTertiaryContainer = ink,
  background = surface0,
  onBackground = ink,
  surface = surface1,
  onSurface = ink,
  surfaceVariant = surface2,
  onSurfaceVariant = muted,
  surfaceTint = Color.Transparent,
  inverseSurface = ink,
  inverseOnSurface = surface1,
  error = danger,
  onError = Color.White,
  errorContainer = tintOver(danger, surface1, tintAlpha),
  onErrorContainer = ink,
  outline = border,
  outlineVariant = border,
  scrim = Color.Black,
  surfaceBright = surface1,
  surfaceDim = surface0,
  surfaceContainerLowest = surface1,
  surfaceContainerLow = surface1,
  surfaceContainer = surface1,
  // White cards and dialogs on the grey page, as in the PWA (stock cards and dialogs read these two).
  surfaceContainerHigh = surface1,
  surfaceContainerHighest = surface1,
)

internal fun ContourColors.toDarkScheme(): ColorScheme = darkColorScheme(
  primary = accent,
  onPrimary = accentInk,
  primaryContainer = tintOver(accent, surface1, tintAlpha),
  onPrimaryContainer = ink,
  inversePrimary = LightContour.accent,
  secondary = index,
  onSecondary = surface0,
  secondaryContainer = surface2,
  onSecondaryContainer = ink,
  tertiary = info,
  onTertiary = Color.Black,
  tertiaryContainer = tintOver(info, surface1, tintAlpha),
  onTertiaryContainer = ink,
  background = surface0,
  onBackground = ink,
  surface = surface1,
  onSurface = ink,
  surfaceVariant = surface2,
  onSurfaceVariant = muted,
  surfaceTint = Color.Transparent,
  inverseSurface = ink,
  inverseOnSurface = surface0,
  error = danger,
  onError = accentInk,
  errorContainer = tintOver(danger, surface1, tintAlpha),
  onErrorContainer = ink,
  outline = border,
  outlineVariant = border,
  scrim = Color.Black,
  surfaceBright = surface2,
  surfaceDim = surface0,
  surfaceContainerLowest = surface0,
  surfaceContainerLow = surface1,
  surfaceContainer = surface1,
  surfaceContainerHigh = surface2,
  surfaceContainerHighest = surface2,
)
