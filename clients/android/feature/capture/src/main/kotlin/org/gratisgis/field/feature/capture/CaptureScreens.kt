// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import org.gratisgis.field.core.design.R
import org.gratisgis.field.core.design.ScreenPlaceholder

/** Placeholder for the Capture screen. Replaced by its brief. */
@Composable
fun CapturePlaceholder(modifier: Modifier = Modifier, content: @Composable () -> Unit = {}) {
  ScreenPlaceholder(
    title = stringResource(R.string.screen_capture),
    testTag = "screen.capture",
    modifier = modifier,
    content = content,
  )
}
