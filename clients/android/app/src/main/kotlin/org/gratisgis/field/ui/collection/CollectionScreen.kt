// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.collection

import android.text.format.DateUtils
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.relocation.bringIntoViewRequester
import androidx.compose.material3.Card
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.TextButton
import androidx.compose.foundation.layout.heightIn
import kotlinx.coroutines.launch
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.setValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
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
  /** A draft with a place: show it on the map first (its place, its answers, Continue or Discard). Null opens it at once. */
  onPreviewDraft: ((DraftEntity) -> Unit)? = null,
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
    RemoveDialog(ask, onConfirm = viewModel::confirmRemove, onCancel = viewModel::cancelRemove, onAlsoNetwork = viewModel::setAlsoNetwork)
  }
  s.discardAsk?.let { ask ->
    DiscardDraftDialog(
      photoCount = ask.photos,
      onConfirm = { viewModel.discardDraft(ask.draft) },
      onCancel = viewModel::cancelDiscard,
    )
  }

  val formFirst = s.opens == CollectionEntry.Form
  val scope = androidx.compose.runtime.rememberCoroutineScope()
  val showDrafts: () -> Unit = { scope.launch { draftsInView.bringIntoView() } }
  val phoneDetail = when {
    s.busy -> s.progress?.let { stringResource(R.string.collection_downloading, it.layers, it.features) }
    downloaded -> stringResource(R.string.collection_downloaded, stamp(s.downloadedAt), s.layers.size, s.featureCount)
    else -> stringResource(R.string.collection_not_downloaded)
  }
  // A draft whose collection is no longer on the phone cannot open its form: say why and offer the download (the draft stays).
  var draftToDownload by remember { mutableStateOf<org.gratisgis.field.core.database.DraftEntity?>(null) }
  val page = CollectionPageState(
    title = s.collection.title,
    description = s.collection.description,
    online = online,
    formFirst = formFirst,
    hasMap = s.hasMap,
    downloaded = downloaded,
    busy = s.busy,
    preparing = s.preparing,
    hasLayers = s.layers.isNotEmpty(),
    // Known only once the layers are on the phone: nothing is said about access before then.
    noAdd = s.layers.isNotEmpty() && s.layers.none { it.addable },
    targetLabels = s.formLayers.map { it.label },
    toSend = s.queued.size,
    needYou = s.queued.count { it.status == OutboxStatus.Failed || it.status == OutboxStatus.Conflict },
    drafts = s.drafts.size,
    refusedPhotos = s.refusedPhotos,
    tapMode = s.tapButtons > 0 && s.layers.isNotEmpty(),
    phoneDetail = phoneDetail,
    shortfalls = if (s.busy) s.progress?.shortfalls.orEmpty() else emptyList(),
    pickSkipped = if (s.busy) emptyList() else s.pickChoices.skipped,
    pickAllowed = if (s.busy) emptyList() else s.pickKept.filter { org.gratisgis.field.core.database.PickSources.layerId(it.dataLayerId, it.layerKey) in s.pickChoices.allowed },
    error = s.error,
  )
  val actions = CollectionPageActions(
    newRecord = { index -> s.formLayers.getOrNull(index)?.let(onNewRecord) },
    startOnline = { viewModel.prepareOnline { } },
    openMap = onOpenMap,
    openOutbox = onOpenOutbox,
    showDrafts = showDrafts,
    openSubmissions = onOpenSubmissions,
    openOfflineAreas = onOpenOfflineAreas,
    openTap = onOpenTap,
    // A collection with a map is saved through the "Download this area" sheet: the records and the basemaps
    // chosen there come down together. The sheet needs the map, so it opens there.
    download = { if (!downloaded && online && s.hasMap) onOpenDownloadArea() else askNotifications { viewModel.download() } },
    remove = viewModel::askRemove,
    keepBigSource = viewModel::keepBigSource,
    stopKeepingBigSource = viewModel::stopKeepingBigSource,
  )
  draftToDownload?.let {
    org.gratisgis.field.ui.DraftNeedsDownloadDialog(
      online = online,
      // Layers on the phone but not this draft's: the owner removed it, and downloading again will not bring it back.
      layerGone = s.layers.isNotEmpty(),
      onDownload = { draftToDownload = null; actions.download() },
      onDismiss = { draftToDownload = null },
    )
  }
  CollectionPageContent(page, actions, modifier) {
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
          onClick = {
            val layerHere = d.dataLayerId == null || d.layerKey == null || s.layers.any { it.dataLayerId == d.dataLayerId && it.layerKey == d.layerKey }
            if (!layerHere) draftToDownload = d
            else if (d.geometryJson != null) (onPreviewDraft ?: onResumeDraft)(d) else onResumeDraft(d)
          },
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
  }
}

/** Remove from device: what goes first, then (only when unsent work would be lost) a sharper second question. */
@Composable
private fun RemoveDialog(ask: RemoveAsk, onConfirm: () -> Unit, onCancel: () -> Unit, onAlsoNetwork: (Boolean) -> Unit = {}) {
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
          ask.network?.let { net ->
            androidx.compose.foundation.layout.Row(
              verticalAlignment = androidx.compose.ui.Alignment.CenterVertically,
              modifier = Modifier.testTag("collection.remove.network"),
            ) {
              androidx.compose.material3.Checkbox(checked = ask.alsoNetwork, onCheckedChange = onAlsoNetwork)
              Text(stringResource(R.string.collection_remove_network, android.text.format.Formatter.formatShortFileSize(context, net.bytes)))
            }
          }
          if (ask.networkKept) Text(stringResource(R.string.collection_remove_network_kept), modifier = Modifier.testTag("collection.remove.network_kept"))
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
