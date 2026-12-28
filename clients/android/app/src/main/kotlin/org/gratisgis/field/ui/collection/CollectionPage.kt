// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.collection

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Banner
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.FieldTone
import org.gratisgis.field.core.design.PrimaryButton
import org.gratisgis.field.core.design.SecondaryButton
import org.gratisgis.field.core.design.Spacing

/**
 * Everything the collection page draws, as plain values, so the page can be shown in every state without a portal
 * (the screenshot test does) and the real screen only has to fill this in.
 */
internal data class CollectionPageState(
  val title: String,
  val description: String? = null,
  val online: Boolean = true,
  /** A form-first collection starts a new record from here; a map collection opens its map. */
  val formFirst: Boolean = false,
  val hasMap: Boolean = true,
  val downloaded: Boolean = false,
  val busy: Boolean = false,
  val preparing: Boolean = false,
  /** The layers are on the phone (downloaded, or only prepared for live capture). */
  val hasLayers: Boolean = true,
  val noAdd: Boolean = false,
  /** One button per table that takes records ("New survey" for the only one). */
  val targetLabels: List<String> = emptyList(),
  val toSend: Int = 0,
  /** Of those, how many failed or are in conflict. */
  val needYou: Int = 0,
  val drafts: Int = 0,
  val refusedPhotos: Int = 0,
  val tapMode: Boolean = false,
  /** The line under "On this phone": counts and date, progress, or why nothing is there yet. */
  val phoneDetail: String? = null,
  val shortfalls: List<String> = emptyList(),
  /** Big layers the pick questions choose from that this phone left out (offering to keep them), and ones it keeps because the person chose. */
  val pickSkipped: List<org.gratisgis.field.core.database.PickSources.Skipped> = emptyList(),
  val pickAllowed: List<org.gratisgis.field.core.database.PickSources.Source> = emptyList(),
  val error: String? = null,
)

internal data class CollectionPageActions(
  val newRecord: (Int) -> Unit = {},
  val startOnline: () -> Unit = {},
  val openMap: () -> Unit = {},
  val openOutbox: () -> Unit = {},
  val showDrafts: () -> Unit = {},
  val openSubmissions: () -> Unit = {},
  val openOfflineAreas: () -> Unit = {},
  val openTap: () -> Unit = {},
  val download: () -> Unit = {},
  val remove: () -> Unit = {},
  val keepBigSource: (String, String) -> Unit = { _, _ -> },
  val stopKeepingBigSource: (String, String) -> Unit = { _, _ -> },
)

/**
 * One collection's page: the name once, the notices, the one filled button, the tiles, what is on the phone and the
 * button that changes it. [draftsSection] sits under that, then the error and Remove.
 */
@Composable
internal fun CollectionPageContent(
  p: CollectionPageState,
  a: CollectionPageActions,
  modifier: Modifier = Modifier,
  draftsSection: @Composable ColumnScope.() -> Unit = {},
) {
  Column(
    modifier = modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = Spacing.s16),
    verticalArrangement = Arrangement.spacedBy(Spacing.s12),
  ) {
    // The name, once, as wide as it needs: it wraps, it is never cut. The bar above carries only Back.
    Text(
      p.title,
      style = MaterialTheme.typography.headlineMedium,
      color = MaterialTheme.colorScheme.onBackground,
      modifier = Modifier.padding(top = Spacing.s8).semantics { heading() }.testTag("collection.title"),
    )
    p.description?.trim()?.takeIf { it.isNotEmpty() }?.let { text ->
      // A few lines of it, with a way to read the rest.
      var open by rememberSaveable { mutableStateOf(false) }
      Column {
        Text(text, style = MaterialTheme.typography.bodyMedium, color = Contour.colors.muted, maxLines = if (open) Int.MAX_VALUE else 3, overflow = TextOverflow.Ellipsis)
        if (text.length > 140) {
          TextButton(
            onClick = { open = !open },
            contentPadding = PaddingValues(0.dp),
            modifier = Modifier.testTag("collection.description.toggle"),
          ) {
            Text(stringResource(if (open) R.string.collection_description_less else R.string.collection_description_more))
          }
        }
      }
    }
    if (p.busy) LinearProgressIndicator(Modifier.fillMaxWidth())

    // Notices first: what the person must know before they act.
    if (!p.online) {
      Banner(stringResource(R.string.collection_notice_offline), FieldTone.Warn, FieldIcons.cloudOff, Modifier.testTag("collection.notice.offline"))
    }
    if (p.refusedPhotos > 0) {
      Banner(
        pluralStringResource(R.plurals.collection_notice_refused, p.refusedPhotos, p.refusedPhotos),
        FieldTone.Danger,
        FieldIcons.alertTriangle,
        Modifier.clickable(onClickLabel = stringResource(R.string.collection_notice_open_outbox), role = Role.Button, onClick = a.openOutbox).testTag("collection.notice.refused"),
      )
    }
    if (p.noAdd) {
      Banner(stringResource(R.string.collection_notice_no_add), FieldTone.Info, FieldIcons.circleSlash, Modifier.testTag("collection.notice.no_add"))
    }

    // The one filled button on the page.
    if (p.formFirst) {
      if (p.targetLabels.isNotEmpty()) {
        p.targetLabels.forEachIndexed { index, label ->
          PrimaryButton(
            text = if (p.targetLabels.size == 1) stringResource(R.string.collection_new_survey) else stringResource(R.string.collection_new_named, label),
            onClick = { a.newRecord(index) },
            // The first download has nothing to fill in yet; an update keeps the old copy usable until it is whole.
            enabled = !(p.busy && !p.downloaded),
            icon = FieldIcons.plus,
            modifier = Modifier.fillMaxWidth().testTag("collection.new_record"),
          )
        }
      } else if (!p.hasLayers) {
        // Nothing on the device to fill in yet: fetch the forms (no records, no map) so the person can start now.
        PrimaryButton(
          text = stringResource(R.string.collection_start_online),
          onClick = a.startOnline,
          enabled = !p.busy && !p.preparing && p.online,
          loading = p.preparing,
          modifier = Modifier.fillMaxWidth().testTag("collection.start_online"),
        )
        if (!p.online) Text(stringResource(R.string.collection_open_online_needs_connection), style = MaterialTheme.typography.bodySmall)
      }
    } else if (p.downloaded) {
      PrimaryButton(
        text = stringResource(R.string.collection_open_map),
        onClick = a.openMap,
        enabled = !p.busy,
        icon = FieldIcons.map,
        modifier = Modifier.fillMaxWidth().testTag("collection.open_map"),
      )
    } else {
      // Offline the map could only show a different collection, so say why it is grey instead.
      PrimaryButton(
        text = stringResource(R.string.collection_open_online),
        onClick = a.openMap,
        enabled = !p.busy && p.online,
        icon = FieldIcons.map,
        modifier = Modifier.fillMaxWidth().testTag("collection.open_online"),
      )
      if (!p.online) {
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
          value = p.toSend.toString(),
          attention = if (p.needYou > 0) attentionLabel else null,
          hint = stringResource(R.string.collection_hint_outbox).takeIf { p.toSend > 0 },
          onClick = a.openOutbox.takeIf { p.toSend > 0 },
          description = listOfNotNull(stringResource(R.string.collection_tile_a11y, toSendLabel, p.toSend.toString()), attentionLabel.takeIf { p.needYou > 0 }).joinToString(". "),
        ),
      )
      add(
        TileSpec(
          title = draftsLabel,
          icon = FieldIcons.pencil,
          tag = "collection.tile.drafts",
          value = p.drafts.toString(),
          hint = stringResource(R.string.collection_hint_drafts).takeIf { p.drafts > 0 },
          // The drafts are listed lower on this page, with Discard on each: this brings them into view.
          onClick = a.showDrafts.takeIf { p.drafts > 0 },
          description = stringResource(R.string.collection_tile_a11y, draftsLabel, p.drafts.toString()),
        ),
      )
      add(
        TileSpec(
          title = stringResource(R.string.submissions_title),
          icon = FieldIcons.listChecks,
          tag = "collection.submissions",
          hint = stringResource(R.string.collection_hint_submissions),
          onClick = a.openSubmissions,
          description = stringResource(R.string.submissions_title),
        ),
      )
      if (p.hasMap || !p.formFirst) {
        if (p.formFirst) {
          add(
            TileSpec(
              title = stringResource(R.string.collection_open_map),
              icon = FieldIcons.map,
              tag = "collection.open_map",
              hint = stringResource(R.string.collection_hint_map),
              onClick = a.openMap.takeIf { p.downloaded || p.online },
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
            onClick = a.openOfflineAreas,
            description = stringResource(R.string.collection_offline_areas),
          ),
        )
      }
      if (p.tapMode) {
        add(
          TileSpec(
            title = stringResource(R.string.tap_open),
            icon = FieldIcons.crosshair,
            tag = "collection.open_tap",
            hint = stringResource(R.string.collection_hint_tap),
            onClick = a.openTap.takeIf { !p.busy },
            description = stringResource(R.string.tap_open),
          ),
        )
      }
    }
    TileGrid(tiles)

    // What is on the phone: information, then the one button that changes it.
    val phoneTitle = stringResource(
      when {
        p.busy -> R.string.collection_tile_downloading
        p.downloaded -> R.string.collection_tile_on_phone
        else -> R.string.collection_tile_not_on_phone
      },
    )
    WideTile(
      TileSpec(
        title = phoneTitle,
        icon = if (p.busy) FieldIcons.download else if (p.downloaded) FieldIcons.check else FieldIcons.cloudOff,
        tag = "collection.status",
        detail = p.phoneDetail,
        description = listOfNotNull(phoneTitle, p.phoneDetail).joinToString(". "),
      ),
    )
    p.shortfalls.forEach { Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall) }
    // A big layer a pick question chooses from: left out unless the person says to keep it, and the choice can be undone here.
    p.pickSkipped.forEach { s ->
      val mb = org.gratisgis.field.core.database.PickSources.approxMegabytes(s.featureCount)
      Text(
        stringResource(R.string.pick_big_note, s.label, s.featureCount),
        style = MaterialTheme.typography.bodySmall,
        color = Contour.colors.muted,
        modifier = Modifier.testTag("collection.pickbig.note"),
      )
      SecondaryButton(
        text = stringResource(R.string.pick_big_keep, mb),
        onClick = { a.keepBigSource(s.dataLayerId, s.layerKey) },
        enabled = !p.busy && p.online,
        contentColor = Contour.colors.accent,
        modifier = Modifier.fillMaxWidth().testTag("collection.pickbig.keep"),
      )
    }
    p.pickAllowed.forEach { s ->
      Text(
        stringResource(R.string.pick_big_kept, s.label, s.featureCount, org.gratisgis.field.core.database.PickSources.approxMegabytes(s.featureCount)),
        style = MaterialTheme.typography.bodySmall,
        color = Contour.colors.muted,
      )
      SecondaryButton(
        text = stringResource(R.string.pick_big_stop),
        onClick = { a.stopKeepingBigSource(s.dataLayerId, s.layerKey) },
        enabled = !p.busy,
        contentColor = Contour.colors.accent,
        modifier = Modifier.fillMaxWidth().testTag("collection.pickbig.stop"),
      )
    }
    if (p.busy) Text(stringResource(R.string.collection_download_continues), style = MaterialTheme.typography.bodySmall, color = Contour.colors.muted)
    SecondaryButton(
      text = stringResource(if (p.downloaded) R.string.collection_update else R.string.collection_download),
      onClick = a.download,
      enabled = !p.busy && p.online,
      icon = FieldIcons.cloudDownload,
      contentColor = Contour.colors.accent,
      modifier = Modifier.fillMaxWidth().testTag("collection.download"),
    )
    if (!p.online && !p.busy) Text(stringResource(R.string.collection_open_online_needs_connection), style = MaterialTheme.typography.bodySmall, color = Contour.colors.muted)

    draftsSection()
    p.error?.let { Text(it, color = MaterialTheme.colorScheme.error) }
    if (p.downloaded) {
      // Quiet and apart, in the error colour: it deletes the copy (and any work not yet sent), so it is
      // not next to the buttons a wet thumb reaches for.
      TextButton(
        onClick = a.remove,
        enabled = !p.busy,
        colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
        modifier = Modifier.fillMaxWidth().padding(top = Spacing.s16, bottom = Spacing.s24).heightIn(min = 56.dp).testTag("collection.remove"),
      ) { Text(stringResource(R.string.collection_remove)) }
    }
  }
}
