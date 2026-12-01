// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import org.gratisgis.field.core.design.R
import org.gratisgis.field.core.design.ScreenPlaceholder

/** Placeholder for the Map screen. Replaced by its brief. */
@Composable
fun MapPlaceholder(modifier: Modifier = Modifier, content: @Composable () -> Unit = {}) {
  ScreenPlaceholder(
    title = stringResource(R.string.screen_map),
    testTag = "screen.map",
    modifier = modifier,
    content = content,
  )
}

/** Placeholder for the feature details sheet (1h), owned by M3. */
@Composable
fun FeatureDetailsPlaceholder(modifier: Modifier = Modifier) {
  ScreenPlaceholder(
    title = stringResource(R.string.screen_feature_details),
    testTag = "screen.feature_details",
    modifier = modifier,
  )
}
