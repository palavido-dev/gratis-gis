// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Shapes
import androidx.compose.ui.unit.dp

/**
 * Radii: sm 4, md 8 (buttons and inputs), lg 12 (cards), xl 16 (sheets,
 * on the top corners only). Pills, chips, the Add button and map
 * controls use [androidx.compose.foundation.shape.CircleShape] or a
 * fully rounded shape.
 */
internal val ContourShapes = Shapes(
  extraSmall = RoundedCornerShape(4.dp),
  small = RoundedCornerShape(8.dp),
  medium = RoundedCornerShape(12.dp),
  large = RoundedCornerShape(16.dp),
  extraLarge = RoundedCornerShape(topStart = 16.dp, topEnd = 16.dp),
)
