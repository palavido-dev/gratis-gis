// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.compose.material3.Typography
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

/**
 * The PWA field theme's ladder (apps/portal-web/src/app/globals.css,
 * `.field-theme`): 13, 15, 17, 20+ in the phone's own font, because a
 * field app is read at arm's length in sun. Nothing is smaller than 13sp
 * and nothing is a thin weight. All sizes are sp so the system font scale
 * applies; layouts are checked at 1.3 and 2.0.
 *
 * Mapped onto the Material roles so stock components pick it up:
 *
 * | role                | size / line | weight   | use                               |
 * | headlineLarge       | 34 / 41     | bold     | Collections title                 |
 * | headlineMedium      | 28 / 34     | bold     | screen titles                     |
 * | headlineSmall, titleLarge | 22 / 28 | semibold | section and page titles         |
 * | titleMedium, labelLarge | 17 / 22 | semibold | header title, row title, buttons |
 * | bodyLarge           | 17 / 24     | regular  | form values, paragraphs           |
 * | titleSmall          | 15 / 20     | semibold | field labels                      |
 * | bodyMedium          | 15 / 20     | regular  | secondary lines                   |
 * | labelMedium         | 15 / 20     | medium   | small buttons                     |
 * | bodySmall, labelSmall | 13 / 18   | regular / medium | captions, helper text, chips |
 *
 * The platform sans family is the PWA's system stack on Android, so no
 * font file is bundled.
 */
private val Sans = FontFamily.SansSerif

/** Coordinates, accuracy and counts: tabular figures so numbers do not jitter as they update. */
val ContourMono = TextStyle(
  fontFamily = FontFamily.Monospace,
  fontWeight = FontWeight.Medium,
  fontSize = 15.sp,
  lineHeight = 20.sp,
  fontFeatureSettings = "tnum",
)

private fun style(size: Int, line: Int, weight: FontWeight, tracking: Double = 0.0) = TextStyle(
  fontFamily = Sans,
  fontWeight = weight,
  fontSize = size.sp,
  lineHeight = line.sp,
  letterSpacing = tracking.sp,
)

internal val ContourTypography = Typography(
  displayLarge = style(34, 41, FontWeight.Bold, -0.4),
  displayMedium = style(34, 41, FontWeight.Bold, -0.4),
  displaySmall = style(28, 34, FontWeight.Bold, -0.3),
  headlineLarge = style(34, 41, FontWeight.Bold, -0.4),
  headlineMedium = style(28, 34, FontWeight.Bold, -0.3),
  headlineSmall = style(22, 28, FontWeight.SemiBold),
  titleLarge = style(22, 28, FontWeight.SemiBold),
  titleMedium = style(17, 22, FontWeight.SemiBold),
  titleSmall = style(15, 20, FontWeight.SemiBold),
  bodyLarge = style(17, 24, FontWeight.Normal),
  bodyMedium = style(15, 20, FontWeight.Normal),
  bodySmall = style(13, 18, FontWeight.Normal),
  labelLarge = style(17, 22, FontWeight.SemiBold),
  labelMedium = style(15, 20, FontWeight.Medium),
  labelSmall = style(13, 18, FontWeight.Medium),
)
