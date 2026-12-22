// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.about

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Spacing

/**
 * About: the app's version, its license, where the source code lives, and the open-source notices that
 * MIT, BSD, ISC and Apache licenses require to ship with the app. The same screen as on iOS (Account > About).
 */
@Composable
fun AboutScreen(modifier: Modifier = Modifier) {
  var open by remember { mutableStateOf<Acknowledgement?>(null) }
  open?.let { item ->
    // The full license text of one component. Back returns to the list.
    BackHandler { open = null }
    Column(
      modifier
        .fillMaxSize()
        .testTag("about.license")
        .verticalScroll(rememberScrollState())
        .padding(Spacing.s16),
      verticalArrangement = Arrangement.spacedBy(Spacing.s12),
    ) {
      Text(item.name, style = MaterialTheme.typography.titleMedium)
      SelectionContainer {
        Text(item.text, style = MaterialTheme.typography.bodySmall, fontFamily = FontFamily.Monospace)
      }
    }
    return
  }

  val context = LocalContext.current
  val version = remember(context) {
    runCatching { context.packageManager.getPackageInfo(context.packageName, 0).versionName }.getOrNull() ?: ""
  }
  val uriHandler = LocalUriHandler.current
  Column(
    modifier
      .fillMaxSize()
      .testTag("about.screen")
      .verticalScroll(rememberScrollState())
      .padding(horizontal = Spacing.s16, vertical = Spacing.s8),
    verticalArrangement = Arrangement.spacedBy(Spacing.s12),
  ) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
      Text(stringResource(R.string.about_field_app), Modifier.weight(1f), style = MaterialTheme.typography.bodyMedium)
      Text(
        version,
        style = MaterialTheme.typography.bodyMedium,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
        modifier = Modifier.testTag("about.version"),
      )
    }
    Text(stringResource(R.string.about_license_body), style = MaterialTheme.typography.bodyMedium)
    Column(
      Modifier
        .fillMaxWidth()
        .heightIn(min = Spacing.touchTarget)
        .clickable { uriHandler.openUri(Acknowledgements.SOURCE_URL) }
        .testTag("about.source_link"),
      verticalArrangement = Arrangement.Center,
    ) {
      Text(stringResource(R.string.about_source_code), style = MaterialTheme.typography.titleSmall)
      Text(
        Acknowledgements.SOURCE_URL,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
      )
    }
    HorizontalDivider()
    Text(stringResource(R.string.about_acknowledgements), style = MaterialTheme.typography.titleMedium)
    Acknowledgements.all.forEach { item ->
      Column(
        Modifier
          .fillMaxWidth()
          .heightIn(min = Spacing.touchTarget)
          .clickable { open = item }
          .testTag("about.ack"),
        verticalArrangement = Arrangement.Center,
      ) {
        Text("${item.name} (${item.license})", style = MaterialTheme.typography.titleSmall)
        Text(item.notice, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
      }
    }
  }
}
