// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.offline

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import org.gratisgis.field.core.design.R
import org.gratisgis.field.core.design.ScreenPlaceholder

/** Placeholder for the Offline areas screen. Replaced by its brief. */
@Composable
fun OfflineAreasPlaceholder(modifier: Modifier = Modifier, content: @Composable () -> Unit = {}) {
  ScreenPlaceholder(
    title = stringResource(R.string.screen_offline_areas),
    testTag = "screen.offline_areas",
    modifier = modifier,
    content = content,
  )
}

/** Placeholder for the account and storage screen (1l), owned by O2. */
@Composable
fun AccountPlaceholder(modifier: Modifier = Modifier) {
  ScreenPlaceholder(
    title = stringResource(R.string.screen_account),
    testTag = "screen.account",
    modifier = modifier,
  )
}
