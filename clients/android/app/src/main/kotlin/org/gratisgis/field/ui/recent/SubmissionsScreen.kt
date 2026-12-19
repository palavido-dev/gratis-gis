// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.recent

import org.gratisgis.field.feature.map.SymbolSwatch
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.material3.MaterialTheme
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
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.time.temporal.ChronoUnit

/** How far back the list goes. The log itself keeps 30 days. */
private const val SUBMISSION_DAYS = 14L

/**
 * What this phone submitted on a form-only collection (it has no map, so no Recent sheet), newest first and
 * grouped by day, with where each one is on its way to the portal. Tapping a row opens it; a record still
 * waiting opens the Outbox. Several a day is normal, so nothing here warns about duplicates.
 */
@Composable
fun SubmissionsScreen(
  app: FieldApplication,
  collectionId: String,
  onOpen: (RecentRow) -> Unit,
  onOpenOutbox: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val zone = remember { ZoneId.systemDefault() }
  val now = remember { Instant.now() }
  val since = remember { RecentModel.startOfToday(now, zone).minus(SUBMISSION_DAYS, ChronoUnit.DAYS) }
  val saved by remember(collectionId) { app.db.submissions().observeSince(collectionId, since.toString()) }
    .collectAsStateWithLifecycle(initialValue = emptyList())
  val queue by remember { app.db.queue().observeAll() }.collectAsStateWithLifecycle(initialValue = emptyList())
  val blobs by remember { app.db.blobs().observeEvery() }.collectAsStateWithLifecycle(initialValue = emptyList())
  val labels by produceState(emptyMap<String, String>(), collectionId) {
    value = withContext(Dispatchers.IO) {
      val mapNames = app.mapRepository.layerNames(collectionId)
      app.db.layers().forCollection(collectionId).associate { "${it.dataLayerId}/${it.layerKey}" to (mapNames["${it.dataLayerId}/${it.layerKey}"] ?: it.label) }
    }
  }
  // Only what was added: an edit or a delete of a record is not a submission.
  val plain = remember(saved, queue, blobs, labels) {
    app.accountScope()?.let { RecentModel.rows(saved, queue, blobs, labels, it, since) }.orEmpty().filter { it.op == "insert" }
  }
  val allRows by produceState(plain, plain, collectionId) { value = RecentTitles.fill(app, collectionId, plain) }
  var layerFilter by remember(collectionId) { mutableStateOf<String?>(null) }
  val rows = RecentModel.filtered(allRows, layerFilter)
  val time = remember { DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withZone(zone) }
  val day = remember { DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withZone(zone) }
  val today = remember { LocalDate.ofInstant(now, zone) }
  val todayLabel = stringResource(R.string.submissions_today)
  val yesterdayLabel = stringResource(R.string.submissions_yesterday)

  if (allRows.isEmpty()) {
    Text(
      stringResource(R.string.submissions_empty),
      style = MaterialTheme.typography.bodyLarge,
      modifier = modifier.padding(Spacing.gutter).testTag("submissions.empty"),
    )
    return
  }
  val groups = rows.groupBy { LocalDate.ofInstant(it.at, zone) }.toSortedMap(compareByDescending { it })
  LazyColumn(modifier.fillMaxSize().testTag("submissions.list")) {
    item(key = "layer-filter") {
      LayerFilterChips(RecentModel.layersOf(allRows), layerFilter, { layerFilter = it })
    }
    groups.forEach { (date, list) ->
      item(key = "day-$date") {
        Text(
          when (date) {
            today -> todayLabel
            today.minusDays(1) -> yesterdayLabel
            else -> day.format(date.atStartOfDay(zone))
          },
          style = MaterialTheme.typography.titleMedium,
          modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s8),
        )
      }
      list.forEach { row ->
        item(key = row.id) {
          Row(
            Modifier
              .fillMaxWidth()
              .heightIn(min = 64.dp)
              .clickable(role = Role.Button) { if (row.state == RecentState.Sent) onOpen(row) else onOpenOutbox() }
              .padding(horizontal = Spacing.gutter, vertical = Spacing.s8)
              .testTag("submissions.row.${row.globalId}"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Spacing.s12),
          ) {
            SymbolSwatch(row.symbol)
            Column(Modifier.weight(1f)) {
              Text(RecentModel.headline(row), style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
              // What the headline does not say: the record's title under a class, the layer, then the time.
              Text(RecentModel.subline(row, time.format(row.at)), style = MaterialTheme.typography.bodyMedium, color = Contour.colors.muted, maxLines = 2, overflow = TextOverflow.Ellipsis)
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
      }
    }
  }
}
