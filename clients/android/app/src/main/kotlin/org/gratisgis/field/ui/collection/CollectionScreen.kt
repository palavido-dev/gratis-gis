// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.collection

import android.text.format.DateUtils
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.TextButton
import androidx.compose.foundation.layout.heightIn
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import org.gratisgis.field.ui.DiscardDraftDialog
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.R
import org.gratisgis.field.core.database.DraftEntity
import java.time.Instant

/**
 * One collection: take it offline, open it on the map, and carry on with
 * drafts. Adding a feature is on the map, where the place is chosen.
 */
@Composable
fun CollectionScreen(
  viewModel: CollectionViewModel,
  online: Boolean,
  onOpenMap: () -> Unit,
  onOpenOfflineAreas: () -> Unit,
  onResumeDraft: (DraftEntity) -> Unit,
  modifier: Modifier = Modifier,
  /** Opened from the "N drafts" chip: bring the drafts into view. */
  scrollToDrafts: Boolean = false,
) {
  val s by viewModel.state.collectAsStateWithLifecycle()
  val context = androidx.compose.ui.platform.LocalContext.current
  fun stamp(iso: String?): String = iso?.let {
    runCatching {
      DateUtils.formatDateTime(
        context,
        Instant.parse(it).toEpochMilli(),
        DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_SHOW_TIME or DateUtils.FORMAT_ABBREV_ALL,
      )
    }.getOrDefault(it)
  }.orEmpty()
  val downloaded = s.downloadedAt != null
  val draftsInView = androidx.compose.runtime.remember { androidx.compose.foundation.relocation.BringIntoViewRequester() }
  androidx.compose.runtime.LaunchedEffect(scrollToDrafts, s.drafts.isNotEmpty()) {
    if (scrollToDrafts && s.drafts.isNotEmpty()) draftsInView.bringIntoView()
  }
  // What is on the device may have changed since this page was last shown (a draft left on the map).
  LaunchedEffect(Unit) { viewModel.refresh() }
  s.removeAsk?.let { ask ->
    RemoveDialog(ask, onConfirm = viewModel::confirmRemove, onCancel = viewModel::cancelRemove)
  }
  s.discardAsk?.let { ask ->
    DiscardDraftDialog(
      photoCount = ask.photos,
      onConfirm = { viewModel.discardDraft(ask.draft) },
      onCancel = viewModel::cancelDiscard,
    )
  }

  Column(
    modifier = modifier.fillMaxSize().padding(horizontal = 24.dp).verticalScroll(rememberScrollState()),
    verticalArrangement = Arrangement.spacedBy(12.dp),
  ) {
    s.collection.description?.takeIf { it.isNotBlank() }?.let { Text(it, style = MaterialTheme.typography.bodyMedium) }
    if (s.busy) LinearProgressIndicator(Modifier.fillMaxWidth())

    Text(
      if (downloaded) {
        stringResource(R.string.collection_downloaded, stamp(s.downloadedAt), s.layers.size, s.featureCount)
      } else {
        stringResource(R.string.collection_not_downloaded)
      },
      style = MaterialTheme.typography.bodyMedium,
      modifier = Modifier.testTag("collection.status"),
    )
    s.progress?.takeIf { s.busy }?.let { p ->
      Text(stringResource(R.string.collection_downloading, p.layers, p.features), style = MaterialTheme.typography.bodySmall)
      p.shortfalls.forEach { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
    }

    if (downloaded) {
      Button(onClick = onOpenMap, enabled = !s.busy, modifier = Modifier.fillMaxWidth().testTag("collection.open_map")) {
        Text(stringResource(R.string.collection_open_map))
      }
      OutlinedButton(onClick = viewModel::download, enabled = !s.busy, modifier = Modifier.fillMaxWidth().testTag("collection.download")) {
        Text(stringResource(R.string.collection_update))
      }
    } else {
      Button(onClick = viewModel::download, enabled = !s.busy, modifier = Modifier.fillMaxWidth().testTag("collection.download")) {
        Text(stringResource(R.string.collection_download))
      }
      // Offline the map could only show a different collection, so say why it is grey instead.
      OutlinedButton(onClick = onOpenMap, enabled = !s.busy && online, modifier = Modifier.fillMaxWidth().testTag("collection.open_online")) {
        Text(stringResource(R.string.collection_open_online))
      }
      if (!online) {
        Text(
          stringResource(R.string.collection_open_online_needs_connection),
          style = MaterialTheme.typography.bodySmall,
          modifier = Modifier.testTag("collection.open_online.reason"),
        )
      }
      Text(stringResource(R.string.collection_open_map_needs_download), style = MaterialTheme.typography.bodySmall)
    }

    OutlinedButton(onClick = onOpenOfflineAreas, modifier = Modifier.fillMaxWidth().testTag("collection.offline_areas")) {
      Text(stringResource(R.string.collection_offline_areas))
    }

    if (s.drafts.isNotEmpty()) {
      Text(
        stringResource(R.string.collection_drafts_title),
        style = MaterialTheme.typography.titleMedium,
        modifier = Modifier.bringIntoViewRequester(draftsInView),
      )
      s.drafts.forEach { d ->
        val layerLabel = s.layers.firstOrNull { it.dataLayerId == d.dataLayerId && it.layerKey == d.layerKey }?.label
          ?: stringResource(R.string.collection_draft_unknown_layer)
        Card(onClick = { onResumeDraft(d) }, modifier = Modifier.fillMaxWidth().testTag("collection.draft")) {
          Row(Modifier.padding(start = 12.dp, top = 4.dp, bottom = 4.dp), horizontalArrangement = Arrangement.SpaceBetween) {
            Text(
              stringResource(R.string.collection_draft_row, layerLabel, stamp(d.updatedAt)),
              style = MaterialTheme.typography.bodyMedium,
              modifier = Modifier.weight(1f).padding(vertical = 8.dp),
            )
            TextButton(onClick = { viewModel.askDiscard(d) }, modifier = Modifier.testTag("collection.draft.discard")) {
              Text(stringResource(R.string.collection_draft_discard))
            }
          }
        }
      }
    }
    s.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    if (downloaded) {
      // Quiet and apart, in the error colour: it deletes the copy (and any work not yet sent), so it is
      // not next to the buttons a wet thumb reaches for.
      TextButton(
        onClick = viewModel::askRemove,
        enabled = !s.busy,
        colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
        modifier = Modifier.fillMaxWidth().padding(top = 16.dp, bottom = 24.dp).heightIn(min = 56.dp).testTag("collection.remove"),
      ) { Text(stringResource(R.string.collection_remove)) }
    }
  }
}

/** Remove from device: what goes first, then (only when unsent work would be lost) a sharper second question. */
@Composable
private fun RemoveDialog(ask: RemoveAsk, onConfirm: () -> Unit, onCancel: () -> Unit) {
  val p = ask.preview
  val context = androidx.compose.ui.platform.LocalContext.current
  AlertDialog(
    onDismissRequest = onCancel,
    title = { Text(stringResource(if (ask.final) R.string.collection_remove_final_title else R.string.collection_remove_title)) },
    text = {
      Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        if (ask.final) {
          Text(stringResource(R.string.collection_remove_final_body, p.unsentEdits, p.drafts, p.photos), color = MaterialTheme.colorScheme.error)
        } else {
          Text(stringResource(R.string.collection_remove_body))
          if (p.bytes > 0) Text(stringResource(R.string.collection_remove_frees, android.text.format.Formatter.formatShortFileSize(context, p.bytes)))
          if (p.losesWork) {
            Text(
              stringResource(R.string.collection_remove_unsent, p.unsentEdits, p.drafts, p.photos),
              color = MaterialTheme.colorScheme.error,
              modifier = Modifier.testTag("collection.remove.unsent"),
            )
          }
        }
      }
    },
    confirmButton = {
      TextButton(
        onClick = onConfirm,
        colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
        modifier = Modifier.heightIn(min = 56.dp).testTag("collection.remove.confirm"),
      ) {
        Text(stringResource(if (ask.final) R.string.collection_remove_final_confirm else if (p.losesWork) R.string.collection_remove_next else R.string.collection_remove_confirm))
      }
    },
    dismissButton = {
      TextButton(onClick = onCancel, modifier = Modifier.heightIn(min = 56.dp).testTag("collection.remove.keep")) {
        Text(stringResource(R.string.collection_remove_keep))
      }
    },
    modifier = Modifier.testTag("collection.remove.dialog"),
  )
}
