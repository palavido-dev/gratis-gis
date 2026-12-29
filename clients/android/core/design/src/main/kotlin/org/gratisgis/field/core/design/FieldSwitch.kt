// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SwitchColors
import androidx.compose.material3.SwitchDefaults
import androidx.compose.runtime.Composable

/**
 * The colours of every switch in the app. An off switch keeps a visible outline in the dark theme, where the
 * Material default nearly vanishes against the surface (onSurfaceVariant clears 3:1 for a non-text part).
 */
@Composable
fun fieldSwitchColors(): SwitchColors =
  SwitchDefaults.colors(uncheckedBorderColor = MaterialTheme.colorScheme.onSurfaceVariant)
