// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.home

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.Card
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.feature.outbox.observeBadge
import org.gratisgis.field.ui.SignOutDialog
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.R
import org.gratisgis.field.core.network.ItemSummary

/** Screen `1b`: the collections this account can use, and what is already on the device. */
@Composable
fun CollectionsScreen(
  viewModel: HomeViewModel,
  onOpen: (ItemSummary) -> Unit,
  onOpenAccount: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val state by viewModel.state.collectAsStateWithLifecycle()
  val app = LocalContext.current.applicationContext as FieldApplication
  val unsent by remember(app) { app.outboxEnvironment.observeBadge() }.collectAsStateWithLifecycle(initialValue = 0)
  var confirmSignOut by remember { mutableStateOf(false) }
  if (confirmSignOut) {
    SignOutDialog(
      unsentEdits = unsent,
      onConfirm = {
        confirmSignOut = false
        viewModel.signOut()
      },
      onCancel = { confirmSignOut = false },
    )
  }
  // Drafts and downloads change while other screens are open.
  LaunchedEffect(Unit) { viewModel.refreshLocal() }
  Column(
    modifier = modifier.fillMaxSize().padding(horizontal = 24.dp, vertical = 12.dp),
    verticalArrangement = Arrangement.spacedBy(8.dp),
  ) {
    Text(stringResource(R.string.collections_signed_in_as, state.signedInAs.orEmpty()), style = MaterialTheme.typography.bodyMedium)
    Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
      OutlinedButton(onClick = viewModel::loadCollections, enabled = !state.busy, modifier = Modifier.testTag("collections.refresh")) {
        Text(stringResource(R.string.collections_refresh))
      }
      OutlinedButton(onClick = onOpenAccount, modifier = Modifier.testTag("collections.account")) {
        Text(stringResource(R.string.collections_account))
      }
      TextButton(onClick = { confirmSignOut = true }, modifier = Modifier.testTag("collections.sign_out")) {
        Text(stringResource(R.string.collections_sign_out))
      }
    }
    if (state.busy) LinearProgressIndicator(Modifier.fillMaxWidth())
    if (state.offlineCatalogue) {
      Text(
        stringResource(R.string.collections_offline_catalogue),
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.primary,
      )
    }
    state.error?.let { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
    if (state.collections.isEmpty() && !state.busy) {
      Text(stringResource(R.string.collections_empty), style = MaterialTheme.typography.bodyMedium)
    }
    LazyColumn(verticalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.testTag("collections.list")) {
      items(state.collections, key = { it.id }) { item ->
        Card(onClick = { onOpen(item) }, modifier = Modifier.fillMaxWidth().testTag("collections.item")) {
          Column(Modifier.padding(12.dp)) {
            Text(item.title, style = MaterialTheme.typography.titleSmall)
            val downloaded = item.id in state.downloadedIds
            val drafts = state.draftCounts[item.id] ?: 0
            if (downloaded) {
              Text(
                stringResource(R.string.collections_downloaded),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.primary,
              )
            }
            if (drafts > 0) {
              Text(
                pluralStringResource(R.plurals.collections_drafts, drafts, drafts),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.primary,
              )
            }
            item.description?.takeIf { it.isNotBlank() }?.let {
              Text(it, style = MaterialTheme.typography.bodySmall)
            }
          }
        }
      }
    }
  }
}
