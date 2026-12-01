// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import org.gratisgis.field.core.design.R
import org.gratisgis.field.core.design.ScreenPlaceholder

/** Placeholder for the Camera screen. Replaced by its brief. */
@Composable
fun CameraPlaceholder(modifier: Modifier = Modifier, content: @Composable () -> Unit = {}) {
  ScreenPlaceholder(
    title = stringResource(R.string.screen_camera),
    testTag = "screen.camera",
    modifier = modifier,
    content = content,
  )
}
