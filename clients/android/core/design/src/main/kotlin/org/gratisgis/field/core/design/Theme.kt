// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.ReadOnlyComposable
import androidx.compose.runtime.staticCompositionLocalOf

private val LocalContourColors = staticCompositionLocalOf { LightContour }

/** Tokens Material 3 has no slot for: success, warn, info and the brand contours. */
object Contour {
  val colors: ContourColors
    @Composable
    @ReadOnlyComposable
    get() = LocalContourColors.current
}

/** The app theme: Contour colours, type, shapes. Follows the system light or dark setting. */
@Composable
fun GratisGISFieldTheme(
  darkTheme: Boolean = isSystemInDarkTheme(),
  content: @Composable () -> Unit,
) {
  val contour = if (darkTheme) DarkContour else LightContour
  CompositionLocalProvider(LocalContourColors provides contour) {
    MaterialTheme(
      colorScheme = if (darkTheme) contour.toDarkScheme() else contour.toLightScheme(),
      typography = ContourTypography,
      shapes = ContourShapes,
      content = content,
    )
  }
}

/**
 * The person's choice of light or dark. System follows the phone; the
 * other two override it, because an automatic switch to dark at noon in
 * a shadow is a real failure in the field. Stored per device by the
 * settings screen (a later phase); [isDark] turns it into the flag
 * [GratisGISFieldTheme] takes.
 */
enum class ThemeMode {
  System,
  Light,
  Dark,
  ;

  @Composable
  @ReadOnlyComposable
  fun isDark(): Boolean = when (this) {
    System -> isSystemInDarkTheme()
    Light -> false
    Dark -> true
  }
}
