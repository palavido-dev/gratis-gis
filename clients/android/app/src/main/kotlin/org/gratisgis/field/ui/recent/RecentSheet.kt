// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.recent

import org.gratisgis.field.feature.map.SymbolSwatch
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.FieldTone
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.core.design.StatusChip
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/**
 * What this phone saved today in the collection on the map, newest first. A tap closes the
 * sheet and [onPick] zooms to the feature and opens it.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun RecentSheet(
  app: FieldApplication,
  collectionId: String?,
  onPick: (RecentRow) -> Unit,
  onDismiss: () -> Unit,
) {
  val zone = remember { ZoneId.systemDefault() }
  val since = remember { RecentModel.startOfToday(Instant.now(), zone) }
  val saved by remember(collectionId) {
    app.db.submissions().observeSince(collectionId.orEmpty(), since.toString())
  }.collectAsStateWithLifecycle(initialValue = emptyList())
  val queue by remember { app.db.queue().observeAll() }.collectAsStateWithLifecycle(initialValue = emptyList())
  val blobs by remember { app.db.blobs().observeEvery() }.collectAsStateWithLifecycle(initialValue = emptyList())
  val labels by produceState(emptyMap<String, String>(), collectionId) {
    value = withContext(Dispatchers.IO) {
      collectionId?.let { id ->
        val mapNames = app.mapRepository.layerNames(id)
        app.db.layers().forCollection(id).associate { "${it.dataLayerId}/${it.layerKey}" to (mapNames["${it.dataLayerId}/${it.layerKey}"] ?: it.label) }
      }.orEmpty()
    }
  }
  val plain = remember(saved, queue, blobs, labels) {
    app.accountScope()?.let { RecentModel.rows(saved, queue, blobs, labels, it, since) }.orEmpty()
  }
  val allRows by produceState(plain, plain, collectionId) { value = RecentTitles.fill(app, collectionId, plain) }
  var layerFilter by remember(collectionId) { mutableStateOf<String?>(null) }
  val rows = RecentModel.filtered(allRows, layerFilter)
  val time = remember { DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withZone(zone) }

  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Contour.colors.surface1) {
    Column(Modifier.padding(bottom = Spacing.s16).testTag("recent.sheet")) {
      Text(
        stringResource(R.string.recent_title),
        style = MaterialTheme.typography.titleLarge,
        modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s8),
      )
      LayerFilterChips(RecentModel.layersOf(allRows), layerFilter, { layerFilter = it })
      if (allRows.isEmpty()) {
        Text(
          stringResource(R.string.recent_empty),
          style = MaterialTheme.typography.bodyLarge,
          modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s16).testTag("recent.empty"),
        )
      } else {
        LazyColumn {
          items(rows, key = { it.id }) { row ->
            RecentLine(row, time.format(row.at)) { onDismiss(); onPick(row) }
          }
        }
      }
    }
  }
}

@Composable
private fun RecentLine(row: RecentRow, timeText: String, onClick: () -> Unit) {
  val op = stringResource(
    when (row.op) {
      "insert" -> R.string.recent_op_insert
      "delete" -> R.string.recent_op_delete
      "photo" -> R.string.recent_op_photo
      else -> R.string.recent_op_update
    },
  )
  Row(
    Modifier
      .fillMaxWidth()
      .heightIn(min = 64.dp)
      .clickable(role = Role.Button, onClickLabel = stringResource(R.string.recent_show), onClick = onClick)
      .padding(horizontal = Spacing.gutter, vertical = Spacing.s8)
      .testTag("recent.row.${row.globalId}"),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(Spacing.s12),
  ) {
    SymbolSwatch(row.symbol)
    Column(Modifier.weight(1f)) {
      Text(RecentModel.headline(row), style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
      // What the headline does not say: the record's title under a class, the layer, what was done, then the time.
      Text(RecentModel.subline(row, timeText, op), style = MaterialTheme.typography.bodyMedium, color = Contour.colors.muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
    }
    val (label, tone, icon) = when (row.state) {
      RecentState.Sent -> Triple(R.string.recent_state_sent, FieldTone.Success, FieldIcons.checkCircle)
      RecentState.Waiting -> Triple(R.string.recent_state_waiting, FieldTone.Warn, FieldIcons.cloudUpload)
      RecentState.Sending -> Triple(R.string.recent_state_sending, FieldTone.Info, FieldIcons.cloudUpload)
      RecentState.Photos -> Triple(R.string.recent_state_photos, FieldTone.Info, FieldIcons.image)
      RecentState.Failed -> Triple(R.string.recent_state_failed, FieldTone.Danger, FieldIcons.alertTriangle)
    }
    StatusChip(stringResource(label), tone, icon)
  }
}
