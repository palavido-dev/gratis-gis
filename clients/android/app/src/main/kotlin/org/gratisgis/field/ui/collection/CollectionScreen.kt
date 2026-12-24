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
import androidx.compose.material3.Card
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.TextButton
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.heightIn
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.launch
import org.gratisgis.field.core.design.Banner
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.FieldTone
import org.gratisgis.field.core.design.PrimaryButton
import org.gratisgis.field.core.design.SecondaryButton
import org.gratisgis.field.core.design.Spacing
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
    RemoveDialog(ask, onConfirm = viewModel::confirmRemove, onCancel = viewModel::cancelRemove)
  }
  s.discardAsk?.let { ask ->
    DiscardDraftDialog(
      photoCount = ask.photos,
      onConfirm = { viewModel.discardDraft(ask.draft) },
      onCancel = viewModel::cancelDiscard,
    )
  }

  val formFirst = s.opens == CollectionEntry.Form
  val toSend = s.queued.size
  val needYou = s.queued.count { it.status == OutboxStatus.Failed || it.status == OutboxStatus.Conflict }
  // Known only once the layers are on the phone: nothing is said about access before then.
  val noAdd = s.layers.isNotEmpty() && s.layers.none { it.addable }
  val draftsCount = s.drafts.size
  val scope = androidx.compose.runtime.rememberCoroutineScope()
  val showDrafts: () -> Unit = { scope.launch { draftsInView.bringIntoView() } }

  Column(
    modifier = modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = Spacing.s16),
    verticalArrangement = Arrangement.spacedBy(Spacing.s12),
  ) {
    // The name, once, as wide as it needs: it wraps, it is never cut. The bar above carries only Back.
    Text(
      s.collection.title,
      style = MaterialTheme.typography.headlineMedium,
      modifier = Modifier.padding(top = Spacing.s8).semantics { heading() }.testTag("collection.title"),
    )
    s.collection.description?.takeIf { it.isNotBlank() }?.let {
      Text(it, style = MaterialTheme.typography.bodyMedium, color = Contour.colors.muted)
    }
    if (s.busy) LinearProgressIndicator(Modifier.fillMaxWidth())

    // Notices first: what the person must know before they act.
    if (!online) {
      Banner(stringResource(R.string.collection_notice_offline), FieldTone.Warn, FieldIcons.cloudOff, Modifier.testTag("collection.notice.offline"))
    }
    if (s.refusedPhotos > 0) {
      Banner(
        pluralStringResource(R.plurals.collection_notice_refused, s.refusedPhotos, s.refusedPhotos),
        FieldTone.Danger,
        FieldIcons.alertTriangle,
        Modifier.clickable(onClickLabel = stringResource(R.string.collection_notice_open_outbox), role = Role.Button, onClick = onOpenOutbox).testTag("collection.notice.refused"),
      )
    }
    if (noAdd) {
      Banner(stringResource(R.string.collection_notice_no_add), FieldTone.Info, FieldIcons.circleSlash, Modifier.testTag("collection.notice.no_add"))
    }

    // The one filled button on the page.
    if (formFirst) {
      val ready = s.formLayers.isNotEmpty()
      if (ready) {
        s.formLayers.forEach { layer ->
          PrimaryButton(
            text = if (s.formLayers.size == 1) stringResource(R.string.collection_new_survey) else stringResource(R.string.collection_new_named, layer.label),
            onClick = { onNewRecord(layer) },
            enabled = !s.busy,
            icon = FieldIcons.plus,
            modifier = Modifier.fillMaxWidth().testTag("collection.new_record"),
          )
        }
      } else if (s.layers.isEmpty()) {
        // Nothing on the device to fill in yet: fetch the forms (no records, no map) so the person can start now.
        PrimaryButton(
          text = stringResource(R.string.collection_start_online),
          onClick = { viewModel.prepareOnline { } },
          enabled = !s.busy && !s.preparing && online,
          loading = s.preparing,
          modifier = Modifier.fillMaxWidth().testTag("collection.start_online"),
        )
        if (!online) Text(stringResource(R.string.collection_open_online_needs_connection), style = MaterialTheme.typography.bodySmall)
      }
    } else if (downloaded) {
      PrimaryButton(
        text = stringResource(R.string.collection_open_map),
        onClick = onOpenMap,
        enabled = !s.busy,
        icon = FieldIcons.map,
        modifier = Modifier.fillMaxWidth().testTag("collection.open_map"),
      )
    } else {
      // Offline the map could only show a different collection, so say why it is grey instead.
      PrimaryButton(
        text = stringResource(R.string.collection_open_online),
        onClick = onOpenMap,
        enabled = !s.busy && online,
        icon = FieldIcons.map,
        modifier = Modifier.fillMaxWidth().testTag("collection.open_online"),
      )
      if (!online) {
        Text(
          stringResource(R.string.collection_open_online_needs_connection),
          style = MaterialTheme.typography.bodySmall,
          modifier = Modifier.testTag("collection.open_online.reason"),
        )
      }
      Text(stringResource(R.string.collection_open_map_needs_download), style = MaterialTheme.typography.bodySmall)
    }

    // The tiles: what is waiting, and where to go next. A tile that goes nowhere has no chevron.
    val toSendLabel = stringResource(R.string.collection_tile_to_send)
    val draftsLabel = stringResource(R.string.collection_drafts_title)
    val attentionLabel = stringResource(R.string.collection_tile_attention)
    val tiles = buildList {
      add(
        TileSpec(
          title = toSendLabel,
          icon = FieldIcons.cloudUpload,
          tag = "collection.tile.to_send",
          value = toSend.toString(),
          attention = if (needYou > 0) attentionLabel else null,
          hint = stringResource(R.string.collection_hint_outbox).takeIf { toSend > 0 },
          onClick = onOpenOutbox.takeIf { toSend > 0 },
          description = listOfNotNull(stringResource(R.string.collection_tile_a11y, toSendLabel, toSend.toString()), attentionLabel.takeIf { needYou > 0 }).joinToString(". "),
        ),
      )
      add(
        TileSpec(
          title = draftsLabel,
          icon = FieldIcons.pencil,
          tag = "collection.tile.drafts",
          value = draftsCount.toString(),
          hint = stringResource(R.string.collection_hint_drafts).takeIf { draftsCount > 0 },
          // The drafts are listed lower on this page, with Discard on each: this brings them into view.
          onClick = showDrafts.takeIf { draftsCount > 0 },
          description = stringResource(R.string.collection_tile_a11y, draftsLabel, draftsCount.toString()),
        ),
      )
      add(
        TileSpec(
          title = stringResource(R.string.submissions_title),
          icon = FieldIcons.listChecks,
          tag = "collection.submissions",
          hint = stringResource(R.string.collection_hint_submissions),
          onClick = onOpenSubmissions,
          description = stringResource(R.string.submissions_title),
        ),
      )
      if (s.hasMap || !formFirst) {
        if (formFirst) {
          add(
            TileSpec(
              title = stringResource(R.string.collection_open_map),
              icon = FieldIcons.map,
              tag = "collection.open_map",
              hint = stringResource(R.string.collection_hint_map),
              onClick = onOpenMap.takeIf { downloaded || online },
              description = stringResource(R.string.collection_open_map),
            ),
          )
        }
        add(
          TileSpec(
            title = stringResource(R.string.collection_offline_areas),
            icon = FieldIcons.cloudDownload,
            tag = "collection.offline_areas",
            hint = stringResource(R.string.collection_hint_offline_areas),
            onClick = onOpenOfflineAreas,
            description = stringResource(R.string.collection_offline_areas),
          ),
        )
      }
      if (s.tapButtons > 0 && s.layers.isNotEmpty()) {
        add(
          TileSpec(
            title = stringResource(R.string.tap_open),
            icon = FieldIcons.crosshair,
            tag = "collection.open_tap",
            hint = stringResource(R.string.collection_hint_tap),
            onClick = onOpenTap.takeIf { !s.busy },
            description = stringResource(R.string.tap_open),
          ),
        )
      }
    }
    TileGrid(tiles)

    // What is on the phone: information, then the one button that changes it.
    val phoneTitle = stringResource(
      when {
        s.busy -> R.string.collection_tile_downloading
        downloaded -> R.string.collection_tile_on_phone
        else -> R.string.collection_tile_not_on_phone
      },
    )
    val phoneDetail = when {
      s.busy -> s.progress?.let { stringResource(R.string.collection_downloading, it.layers, it.features) }
      downloaded -> stringResource(R.string.collection_downloaded, stamp(s.downloadedAt), s.layers.size, s.featureCount)
      else -> stringResource(R.string.collection_not_downloaded)
    }
    WideTile(
      TileSpec(
        title = phoneTitle,
        icon = if (downloaded) FieldIcons.check else FieldIcons.cloudOff,
        tag = "collection.status",
        detail = phoneDetail,
        description = listOfNotNull(phoneTitle, phoneDetail).joinToString(". "),
      ),
    )
    s.progress?.takeIf { s.busy }?.shortfalls?.forEach {
      Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
    }
    SecondaryButton(
      text = stringResource(if (downloaded) R.string.collection_update else R.string.collection_download),
      onClick = {
        // A collection with a map is saved through the "Download this area" sheet: the records and the basemaps
        // chosen there come down together. The sheet needs the map, so it opens there.
        if (!downloaded && online && s.hasMap) onOpenDownloadArea() else askNotifications { viewModel.download() }
      },
      enabled = !s.busy,
      icon = FieldIcons.download,
      modifier = Modifier.fillMaxWidth().testTag("collection.download"),
    )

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
          onClick = { if (d.geometryJson != null) (onPreviewDraft ?: onResumeDraft)(d) else onResumeDraft(d) },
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
