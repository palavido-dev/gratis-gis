// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.FieldIcon
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.FieldTone
import org.gratisgis.field.core.design.R as Design
import org.gratisgis.field.core.design.RowChevron
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.core.design.StatusChip
import org.gratisgis.field.feature.map.R as MapR
import org.gratisgis.field.feature.outbox.OutboxModel
import org.gratisgis.field.feature.outbox.observeRows

/**
 * The map header's queue chips, as in the PWA: "Sync 3" while online (or
 * "3 queued" offline) for what waits, and a red "1 refused" for what the
 * server turned down. Each opens the Outbox. Nothing shows when the queue is clear.
 */
@Composable
fun MapHeaderChips(app: FieldApplication, online: Boolean, compact: Boolean, open: () -> Unit) {
  val rows by remember(app) { app.outboxEnvironment.observeRows() }.collectAsStateWithLifecycle(initialValue = emptyList())
  val summary = OutboxModel.summary(rows)
  HeaderChips(summary.waiting + summary.sending, summary.failed + summary.conflict, online, compact, open)
}

/**
 * The chips for [waiting] and [refused] counts. Offline is drawn here too, so
 * on a phone it can fold into the queue chip ("wifi-off 3") instead of taking
 * its own slot: back, a readable title and More must always fit.
 */
@Composable
internal fun HeaderChips(waiting: Int, refused: Int, online: Boolean, compact: Boolean, open: () -> Unit) {
  val merged = !online && compact && waiting > 0
  if (!online && !merged) {
    val offline = stringResource(MapR.string.map_offline)
    StatusChip(
      // Alone, Offline is spelled out: it is the one status to read at a glance in sun.
      label = if (compact && (waiting > 0 || refused > 0)) "" else offline,
      tone = FieldTone.Warn,
      icon = FieldIcons.wifiOff,
      modifier = Modifier.testTag("map.status.offline"),
      description = offline,
    )
  }
  if (waiting > 0) {
    val text = if (online) stringResource(R.string.map_chip_sync, waiting) else pluralStringResource(R.plurals.map_chip_queued, waiting, waiting)
    StatusChip(
      label = if (compact) waiting.toString() else text,
      // A queue folded together with Offline keeps the amber warning, so a person sees at a glance there is no connection.
      tone = if (online || merged) FieldTone.Warn else FieldTone.Neutral,
      icon = if (merged) FieldIcons.wifiOff else FieldIcons.cloudUpload,
      modifier = Modifier.testTag("map.queue"),
      description = if (merged) stringResource(MapR.string.map_offline) + ", " + text else text,
      onClick = open,
    )
  }
  if (refused > 0) {
    val text = pluralStringResource(R.plurals.map_chip_refused, refused, refused)
    StatusChip(
      label = if (compact) refused.toString() else text,
      tone = FieldTone.Danger,
      icon = FieldIcons.alertTriangle,
      modifier = Modifier.testTag("map.refused"),
      description = text,
      onClick = open,
    )
  }
}

/**
 * The More menu as a bottom sheet of 56dp rows (a small dropdown is hard to
 * hit with gloves): the collection's page, Scan to find, Saved today, the Outbox, and Location and instruments.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MapMoreSheet(
  onDismiss: () -> Unit,
  onCollectionPage: () -> Unit,
  onOutbox: () -> Unit,
  onLocation: () -> Unit,
  onRecent: () -> Unit = {},
  onScan: () -> Unit = {},
  onDownloadArea: (() -> Unit)? = null,
  onOfflineAreas: (() -> Unit)? = null,
  onVoicePoints: (() -> Unit)? = null,
  /** Set when the owner linked a utility network to this collection. */
  onTrace: (() -> Unit)? = null,
) {
  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Contour.colors.surface1) {
    Column(Modifier.padding(bottom = Spacing.s16).testTag("map.more_sheet")) {
      // The same order as the iOS app's More menu; Location and instruments is Android's own.
      onDownloadArea?.let { MoreRow(R.string.more_download_area, FieldIcons.download, "more.download_area") { onDismiss(); it() } }
      MoreRow(R.string.more_recent, FieldIcons.listChecks, "more.recent") { onDismiss(); onRecent() }
      MoreRow(R.string.more_scan, FieldIcons.scanBarcode, "more.scan") { onDismiss(); onScan() }
      onTrace?.let { MoreRow(R.string.more_trace, FieldIcons.layers, "more.trace") { onDismiss(); it() } }
      onVoicePoints?.let { MoreRow(R.string.more_voice_points, FieldIcons.mic, "more.voice_points") { onDismiss(); it() } }
      MoreRow(Design.string.screen_outbox, FieldIcons.cloudUpload, "more.outbox") { onDismiss(); onOutbox() }
      onOfflineAreas?.let { MoreRow(R.string.collection_offline_areas, FieldIcons.map, "more.offline_areas") { onDismiss(); it() } }
      MoreRow(R.string.more_collection_page, FieldIcons.clipboardList, "more.collection") { onDismiss(); onCollectionPage() }
      MoreRow(R.string.more_location, FieldIcons.satellite, "more.location") { onDismiss(); onLocation() }
    }
  }
}

@Composable
private fun MoreRow(label: Int, icon: Int, tag: String, onClick: () -> Unit) {
  Row(
    Modifier
      .fillMaxWidth()
      .heightIn(min = 56.dp)
      .clickable(role = Role.Button, onClick = onClick)
      .padding(horizontal = Spacing.gutter)
      .testTag(tag),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = androidx.compose.foundation.layout.Arrangement.spacedBy(Spacing.s16),
  ) {
    FieldIcon(icon, null, tint = MaterialTheme.colorScheme.primary)
    Text(stringResource(label), style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
    RowChevron()
  }
}
