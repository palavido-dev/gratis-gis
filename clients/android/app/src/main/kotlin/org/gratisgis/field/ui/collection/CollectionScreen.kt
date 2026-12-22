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
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.feature.outbox.OutboxStatus
import org.gratisgis.field.feature.outbox.R as OutboxR
import org.gratisgis.field.feature.sync.CollectionEntry
import java.time.Instant

/**
 * One collection: take it offline, open it on the map, and carry on with
 * drafts. Adding a feature is on the map, where the place is chosen. A
 * form-first collection (forms and tables, no place to choose) is the start
 * screen instead: New survey, then Drafts and what is waiting to send.
 */
@Composable
fun CollectionScreen(
  viewModel: CollectionViewModel,
  online: Boolean,
  onOpenMap: () -> Unit,
  onOpenOfflineAreas: () -> Unit,
  /** Opens the map with "Download this area" up: the records and the basemaps chosen there come down together. */
  onOpenDownloadArea: () -> Unit = {},
  onResumeDraft: (DraftEntity) -> Unit,
  modifier: Modifier = Modifier,
  /** A form-first collection: start a new record on this table, on its own full screen. */
  onNewRecord: (LayerEntity) -> Unit = {},
  /** Opens the Outbox, for the records waiting on this page. */
  onOpenOutbox: () -> Unit = {},
  /** A form-only collection: the list of what this phone submitted. */
  onOpenSubmissions: () -> Unit = {},
  /** Tap mode: the owner's board of tap buttons. */
  onOpenTap: () -> Unit = {},
  /** Opened from the "N drafts" chip: bring the drafts into view. */
  scrollToDrafts: Boolean = false,
) {
  val s by viewModel.state.collectAsStateWithLifecycle()
  val askNotifications = org.gratisgis.field.feature.offline.rememberNotificationAsk()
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
  // A draft with a place shows what it is first, with the choice to carry on or throw it away (as on iOS).
  var previewDraft by androidx.compose.runtime.remember { androidx.compose.runtime.mutableStateOf<DraftEntity?>(null) }
  previewDraft?.let { d ->
    val layerLabel = s.layers.firstOrNull { it.dataLayerId == d.dataLayerId && it.layerKey == d.layerKey }?.label
      ?: stringResource(R.string.collection_draft_unknown_layer)
    DraftPreviewSheet(
      layerLabel = layerLabel,
      updated = stamp(d.updatedAt),
      onContinue = { previewDraft = null; onResumeDraft(d) },
      onDiscard = { previewDraft = null; viewModel.askDiscard(d) },
      onClose = { previewDraft = null },
    )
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

    if (s.tapButtons > 0 && s.layers.isNotEmpty()) {
      Button(onClick = onOpenTap, enabled = !s.busy, modifier = Modifier.fillMaxWidth().testTag("collection.open_tap")) {
        Text(stringResource(R.string.tap_open))
      }
    }

    if (s.opens == CollectionEntry.Form) {
      FormStart(s, online, downloaded, onOpenMap, onNewRecord, onOpenSubmissions, viewModel)
    } else {
      if (downloaded) {
        Button(onClick = onOpenMap, enabled = !s.busy, modifier = Modifier.fillMaxWidth().testTag("collection.open_map")) {
          Text(stringResource(R.string.collection_open_map))
        }
        OutlinedButton(onClick = { askNotifications { viewModel.download() } }, enabled = !s.busy, modifier = Modifier.fillMaxWidth().testTag("collection.download")) {
          Text(stringResource(R.string.collection_update))
        }
      } else {
        Button(
          onClick = { if (online && s.hasMap) onOpenDownloadArea() else askNotifications { viewModel.download() } },
          enabled = !s.busy,
          modifier = Modifier.fillMaxWidth().testTag("collection.download"),
        ) {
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
        Card(
          onClick = { if (d.geometryJson != null) previewDraft = d else onResumeDraft(d) },
          modifier = Modifier.fillMaxWidth().testTag("collection.draft"),
        ) {
          Row(Modifier.padding(start = 12.dp, top = 4.dp, bottom = 4.dp), horizontalArrangement = Arrangement.SpaceBetween) {
            val draftLayer = s.layers.firstOrNull { it.dataLayerId == d.dataLayerId && it.layerKey == d.layerKey }
            val draftTitle = androidx.compose.runtime.remember(d.responseJson) { org.gratisgis.field.ui.recent.RecentTitles.ofResponse(d.responseJson, draftLayer?.fieldsJson) }
            val symbol = androidx.compose.runtime.remember(d.responseJson, s.layerSpecs, s.choiceLabels) { org.gratisgis.field.ui.recent.RecentTitles.symbolOfResponse(s.layerSpecs["${d.dataLayerId}/${d.layerKey}"], d.responseJson, s.choiceLabels["${d.dataLayerId}/${d.layerKey}"].orEmpty()) }
            // The class value heads a classified layer's draft; the name from its answers and the layer sit under it.
            val headline = symbol?.classValue ?: draftTitle
            val subline = listOfNotNull(draftTitle?.takeIf { it != headline }, stringResource(R.string.collection_draft_row, layerLabel, stamp(d.updatedAt))).joinToString(" · ")
            org.gratisgis.field.feature.map.SymbolSwatch(symbol, Modifier.align(androidx.compose.ui.Alignment.CenterVertically).padding(end = 12.dp))
            Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
              if (headline != null) {
                Text(headline, style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = androidx.compose.ui.text.style.TextOverflow.Ellipsis)
              }
              Text(subline, style = MaterialTheme.typography.bodyMedium)
            }
            TextButton(onClick = { viewModel.askDiscard(d) }, modifier = Modifier.testTag("collection.draft.discard")) {
              Text(stringResource(R.string.collection_draft_discard))
            }
          }
        }
      }
    }
    if (s.opens == CollectionEntry.Form && s.queued.isNotEmpty()) {
      Text(stringResource(R.string.collection_waiting_title), style = MaterialTheme.typography.titleMedium)
      s.queued.forEach { q ->
        val layerLabel = s.layers.firstOrNull { it.layerKey == q.layerKey }?.label ?: stringResource(R.string.collection_draft_unknown_layer)
        val status = stringResource(
          when (q.status) {
            OutboxStatus.Waiting -> OutboxR.string.outbox_status_waiting
            OutboxStatus.Sending -> OutboxR.string.outbox_status_sending
            OutboxStatus.Failed -> OutboxR.string.outbox_status_failed
            OutboxStatus.Conflict -> OutboxR.string.outbox_status_conflict
          },
        )
        Card(onClick = onOpenOutbox, modifier = Modifier.fillMaxWidth().testTag("collection.queued")) {
          Text(
            stringResource(R.string.collection_queued_row, layerLabel, status, stamp(q.queuedAt)),
            style = MaterialTheme.typography.bodyMedium,
            modifier = Modifier.padding(12.dp),
          )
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

/**
 * The start screen of a form-first collection: a New survey button for each table that takes records
 * (one form: one big button), getting the forms ready first when the collection is not on the device,
 * and the download that makes it work without a signal. The map is one tap away when the collection has one.
 */
@Composable
private fun FormStart(
  s: CollectionState,
  online: Boolean,
  downloaded: Boolean,
  onOpenMap: () -> Unit,
  onNewRecord: (LayerEntity) -> Unit,
  onOpenSubmissions: () -> Unit,
  viewModel: CollectionViewModel,
) {
  val askNotifications = org.gratisgis.field.feature.offline.rememberNotificationAsk()
  val ready = s.formLayers.isNotEmpty()
  if (ready) {
    s.formLayers.forEach { layer ->
      Button(
        onClick = { onNewRecord(layer) },
        enabled = !s.busy,
        modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("collection.new_record"),
      ) {
        Text(if (s.formLayers.size == 1) stringResource(R.string.collection_new_survey) else stringResource(R.string.collection_new_named, layer.label))
      }
    }
  } else {
    // Nothing on the device to fill in yet: fetch the forms (no records, no map) so the person can start now.
    Button(
      onClick = { viewModel.prepareOnline { } },
      enabled = !s.busy && !s.preparing && online,
      modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("collection.start_online"),
    ) {
      Text(stringResource(R.string.collection_start_online))
    }
    if (!online) Text(stringResource(R.string.collection_open_online_needs_connection), style = MaterialTheme.typography.bodySmall)
    if (s.preparing) LinearProgressIndicator(Modifier.fillMaxWidth())
  }
  OutlinedButton(onClick = onOpenSubmissions, modifier = Modifier.fillMaxWidth().testTag("collection.submissions")) {
    Text(stringResource(R.string.submissions_title))
  }
  OutlinedButton(onClick = { askNotifications { viewModel.download() } }, enabled = !s.busy, modifier = Modifier.fillMaxWidth().testTag("collection.download")) {
    Text(stringResource(if (downloaded) R.string.collection_update else R.string.collection_download))
  }
  if (s.hasMap) {
    OutlinedButton(onClick = onOpenMap, enabled = !s.busy && (downloaded || online), modifier = Modifier.fillMaxWidth().testTag("collection.open_map")) {
      Text(stringResource(R.string.collection_open_map))
    }
  }
}

/**
 * A draft's place and what it is, with the choice to carry on with it or throw it away. The same sheet
 * as iOS (Continue this record, Discard).
 */
@androidx.compose.runtime.Composable
@OptIn(androidx.compose.material3.ExperimentalMaterial3Api::class)
private fun DraftPreviewSheet(
  layerLabel: String,
  updated: String,
  onContinue: () -> Unit,
  onDiscard: () -> Unit,
  onClose: () -> Unit,
) {
  androidx.compose.material3.ModalBottomSheet(
    onDismissRequest = onClose,
    containerColor = org.gratisgis.field.core.design.Contour.colors.surface1,
  ) {
    Column(
      Modifier.fillMaxWidth().padding(horizontal = 24.dp).padding(bottom = 24.dp).testTag("draft.preview"),
      verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
      Text(layerLabel, style = MaterialTheme.typography.titleLarge)
      Text(updated, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
      Button(onClick = onContinue, modifier = Modifier.fillMaxWidth().testTag("draft.continue")) {
        Text(stringResource(R.string.map_continue_record))
      }
      TextButton(onClick = onDiscard, modifier = Modifier.fillMaxWidth().testTag("draft.discard")) {
        Text(stringResource(R.string.collection_draft_discard), color = MaterialTheme.colorScheme.error)
      }
    }
  }
}
