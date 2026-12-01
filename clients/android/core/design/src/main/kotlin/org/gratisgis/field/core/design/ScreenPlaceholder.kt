// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.core.design

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource

/**
 * What every screen shows until its brief builds it: the title and one
 * sentence. The tag lets the emulator tests find the screen. `content`
 * is a slot for development-only controls.
 */
@Composable
fun ScreenPlaceholder(
  title: String,
  testTag: String,
  modifier: Modifier = Modifier,
  content: @Composable () -> Unit = {},
) {
  Column(
    modifier = modifier.fillMaxSize().padding(Spacing.s24).testTag(testTag),
    verticalArrangement = Arrangement.spacedBy(Spacing.s12, Alignment.CenterVertically),
    horizontalAlignment = Alignment.CenterHorizontally,
  ) {
    Text(title, style = MaterialTheme.typography.headlineLarge, color = MaterialTheme.colorScheme.onBackground)
    Text(
      stringResource(R.string.placeholder_body),
      style = MaterialTheme.typography.bodyMedium,
      color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
    content()
  }
}
