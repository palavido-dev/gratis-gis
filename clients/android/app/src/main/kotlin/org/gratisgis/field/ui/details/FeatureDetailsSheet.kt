// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.relocation.bringIntoViewRequester
import kotlinx.coroutines.launch
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.feature.sync.RelatedLink
import org.gratisgis.field.feature.sync.RelatedRow
import org.gratisgis.field.feature.sync.RelatedRows
import androidx.lifecycle.compose.LifecycleResumeEffect

/**
 * Design `1h`: the feature's details over the map. A header with the
 * layer's swatch, name and a "Queued" pill while an edit waits to be
 * sent; the attribute rows; Edit, Move and Delete in the footer.
 */
@OptIn(androidx.compose.foundation.ExperimentalFoundationApi::class)
@Composable
fun FeatureDetailsSheet(
  viewModel: FeatureDetailsViewModel,
  swatch: String?,
  onEdit: () -> Unit,
  onMove: () -> Unit,
  onNavigate: () -> Unit,
  onClose: () -> Unit,
  onDeleted: () -> Unit,
  modifier: Modifier = Modifier,
  onOpenRelated: (RelatedLink, RelatedRow) -> Unit = { _, _ -> },
  onAddRelated: (RelatedLink) -> Unit = {},
) {
  val s by viewModel.state.collectAsStateWithLifecycle()
  // Back from a related record's form (a screen of its own): the record just added shows at once.
  LifecycleResumeEffect(viewModel) {
    viewModel.refreshRelated()
    onPauseOrDispose {}
  }
  var openPhoto by rememberSaveable { mutableStateOf<Int?>(null) }
  Surface(
    modifier = modifier.fillMaxWidth().padding(Spacing.s8).testTag("feature.details"),
    shape = MaterialTheme.shapes.large,
    color = MaterialTheme.colorScheme.surface,
    tonalElevation = 3.dp,
    shadowElevation = 8.dp,
  ) {
    Column(Modifier.padding(Spacing.s16), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.s12)) {
        Box(
          Modifier
            .size(26.dp)
            .background(swatch?.let { runCatching { Color(android.graphics.Color.parseColor(it)) }.getOrNull() } ?: MaterialTheme.colorScheme.primary, CircleShape),
        )
        Text(
          s.layerLabel,
          style = MaterialTheme.typography.titleMedium,
          modifier = Modifier.weight(1f).testTag("feature.details.title"),
        )
        if (s.queued) {
          // A pill, not bare text: the state is the first thing a collector checks on a record.
          Surface(
            shape = CircleShape,
            color = Contour.colors.warn.copy(alpha = 0.16f),
            modifier = Modifier.testTag("feature.details.queued"),
          ) {
            Text(
              stringResource(R.string.details_queued),
              style = MaterialTheme.typography.labelLarge,
              color = Contour.colors.warn,
              modifier = Modifier.padding(horizontal = Spacing.s12, vertical = 4.dp),
            )
          }
        }
        TextButton(onClick = onClose, modifier = Modifier.heightIn(min = 48.dp).testTag("feature.details.close")) {
          Text(stringResource(R.string.details_close))
        }
      }

      when {
        s.loading -> Text(stringResource(R.string.details_loading))
        s.missing -> Text(stringResource(R.string.details_missing), modifier = Modifier.testTag("feature.details.missing"))
        else -> {
          val scope = androidx.compose.runtime.rememberCoroutineScope()
          val requesters = androidx.compose.runtime.remember { HashMap<String, androidx.compose.foundation.relocation.BringIntoViewRequester>() }
          val cardRequesters = s.related.associate { it.link.childLayerKey to requesters.getOrPut(it.link.childLayerKey) { androidx.compose.foundation.relocation.BringIntoViewRequester() } }
          Column(
            Modifier.heightIn(max = 320.dp).verticalScroll(rememberScrollState()),
          ) {
            if (s.related.isNotEmpty()) {
              // Chips at the top that jump to each related table's card, as the web field app has them.
              Row(
                Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(bottom = Spacing.s8).testTag("feature.related.chips"),
                horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
              ) {
                s.related.forEach { section ->
                  androidx.compose.material3.AssistChip(
                    onClick = { scope.launch { cardRequesters[section.link.childLayerKey]?.bringIntoView() } },
                    label = { Text(if (section.capped) "${section.link.label} ${section.count}+" else "${section.link.label} ${section.count}") },
                    modifier = Modifier.heightIn(min = 48.dp).testTag("feature.related.chip.${section.link.childLayerKey}"),
                  )
                }
              }
            }
            if (s.photos.isNotEmpty()) {
              PhotoStrip(s.photos, onOpen = { openPhoto = it }, modifier = Modifier.padding(vertical = Spacing.s8))
              HorizontalDivider()
            }
            s.rows.forEach { row ->
              Row(
                Modifier.fillMaxWidth().padding(vertical = Spacing.s8).testTag("feature.row.${row.id}"),
                horizontalArrangement = Arrangement.SpaceBetween,
              ) {
                Text(row.label, style = MaterialTheme.typography.bodyMedium, color = Contour.colors.muted, modifier = Modifier.weight(1f))
                Text(row.value, style = MaterialTheme.typography.bodyMedium, textAlign = TextAlign.End, modifier = Modifier.weight(1f))
              }
              HorizontalDivider()
            }
            s.place?.let {
              Row(Modifier.fillMaxWidth().padding(vertical = Spacing.s8), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(stringResource(R.string.details_coordinates), style = MaterialTheme.typography.bodyMedium, color = Contour.colors.muted, modifier = Modifier.weight(1f))
                Text(it, style = MaterialTheme.typography.bodyMedium, fontFamily = FontFamily.Monospace, textAlign = TextAlign.End, modifier = Modifier.weight(1f).testTag("feature.details.place"))
              }
            }
            s.related.forEach { section ->
              RelatedCard(
                section = section,
                language = viewModel.language,
                formatDateTime = viewModel::formatDateTime,
                onOpen = { row -> onOpenRelated(section.link, row) },
                onAdd = { onAddRelated(section.link) },
                modifier = Modifier.padding(top = Spacing.s12).let { m ->
                  cardRequesters[section.link.childLayerKey]?.let { m.bringIntoViewRequester(it) } ?: m
                },
              )
            }
          }
          if (s.queued) {
            Text(
              stringResource(R.string.details_queued_note),
              style = MaterialTheme.typography.bodySmall,
              color = Contour.colors.muted,
            )
          }
        }
      }

      s.message?.let {
        Text(it, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("feature.details.message"))
      }

      if (!s.loading && !s.missing) {
        when (val w = s.window) {
          EditWindow.Closed -> Text(
            stringResource(R.string.details_window_closed),
            style = MaterialTheme.typography.bodySmall,
            color = Contour.colors.muted,
            modifier = Modifier.testTag("feature.window.closed"),
          )
          is EditWindow.Open -> Text(
            windowLeftText(w.millis),
            style = MaterialTheme.typography.bodySmall,
            color = Contour.colors.muted,
            modifier = Modifier.testTag("feature.window.left"),
          )
          EditWindow.Unlimited -> Unit
        }
      }

      if (!s.loading && !s.missing && s.hasGeometry) {
        // Open to anyone who can see the feature, edit rights or not: walking to it needs neither.
        OutlinedButton(
          onClick = onNavigate,
          modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("feature.navigate"),
        ) { Text(stringResource(R.string.details_navigate)) }
      }

      if (s.canEdit && !s.loading && !s.missing) {
        // Edit is the primary action at full finger height; Move sits beside it. Delete is apart
        // below, quieter and in the error colour, so a phantom touch on a wet screen cannot reach it
        // from the primary button (it still asks before anything is lost).
        Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8), modifier = Modifier.fillMaxWidth()) {
          Button(
            onClick = onEdit,
            enabled = !s.busy,
            modifier = Modifier.weight(1f).heightIn(min = 56.dp).testTag("feature.edit"),
          ) { Text(stringResource(R.string.details_edit)) }
          if (s.canMove) {
            OutlinedButton(
              onClick = onMove,
              enabled = !s.busy,
              modifier = Modifier.weight(1f).heightIn(min = 56.dp).testTag("feature.move"),
            ) { Text(stringResource(R.string.details_move)) }
          }
        }
        TextButton(
          onClick = viewModel::askDelete,
          enabled = !s.busy,
          colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
          modifier = Modifier.fillMaxWidth().padding(top = Spacing.s8).heightIn(min = 48.dp).testTag("feature.delete"),
        ) { Text(stringResource(R.string.details_delete)) }
      }
    }
  }

  openPhoto?.let { index ->
    if (s.photos.isEmpty()) openPhoto = null else PhotoViewer(s.photos, index, onClose = { openPhoto = null })
  }

  if (s.confirmDelete) {
    val warning = s.deleteWarning
    AlertDialog(
      onDismissRequest = viewModel::cancelDelete,
      title = {
        Text(stringResource(if (warning is DeleteWarning.Blocked) R.string.details_delete_blocked_title else R.string.details_delete_title))
      },
      text = {
        when (warning) {
          DeleteWarning.Plain -> Text(stringResource(R.string.details_delete_body))
          is DeleteWarning.Blocked -> Text(
            stringResource(R.string.details_delete_blocked_body, warning.label, warning.count),
            modifier = Modifier.testTag("feature.delete.blocked"),
          )
          is DeleteWarning.Related -> Column(verticalArrangement = Arrangement.spacedBy(Spacing.s8), modifier = Modifier.testTag("feature.delete.related")) {
            Text(stringResource(R.string.details_delete_body))
            if (warning.tables.isNotEmpty()) {
              Text(stringResource(R.string.details_delete_related, warning.tables.joinToString(", ") { (label, n) -> "$label ($n)" }))
            }
            if (warning.unknown) Text(stringResource(R.string.details_delete_related_unknown))
          }
        }
      },
      confirmButton = {
        if (warning !is DeleteWarning.Blocked) {
          TextButton(
            onClick = { viewModel.delete(onDeleted) },
            colors = ButtonDefaults.textButtonColors(contentColor = MaterialTheme.colorScheme.error),
            modifier = Modifier.heightIn(min = 56.dp).testTag("feature.delete.confirm"),
          ) {
            Text(stringResource(if (warning is DeleteWarning.Related) R.string.details_delete_all else R.string.details_delete))
          }
        }
      },
      dismissButton = {
        TextButton(onClick = viewModel::cancelDelete, modifier = Modifier.heightIn(min = 56.dp).testTag("feature.delete.cancel")) {
          Text(stringResource(R.string.dialog_cancel))
        }
      },
      modifier = Modifier.testTag("feature.delete.dialog"),
    )
  }
}

/** "3 days left to edit", in the largest whole unit. */
@Composable
private fun windowLeftText(millis: Long): String {
  val days = millis / 86_400_000L
  val hours = millis / 3_600_000L
  val minutes = maxOf(1L, millis / 60_000L)
  return when {
    days >= 1 -> pluralStringResource(R.plurals.details_window_days, days.toInt(), days.toInt())
    hours >= 1 -> pluralStringResource(R.plurals.details_window_hours, hours.toInt(), hours.toInt())
    else -> pluralStringResource(R.plurals.details_window_minutes, minutes.toInt(), minutes.toInt())
  }
}

/**
 * One related table under the feature: its name and count, the newest few records (this device's unsent
 * ones first, marked), See all, and "Add {record name}" in the table's own words, never a fixed one.
 */
@Composable
private fun RelatedCard(
  section: RelatedSection,
  language: String,
  formatDateTime: (String) -> String?,
  onOpen: (RelatedRow) -> Unit,
  onAdd: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val link = section.link
  var expanded by rememberSaveable(link.dataLayerId, link.childLayerKey) { mutableStateOf(false) }
  Surface(
    modifier = modifier.fillMaxWidth().testTag("feature.related.${link.childLayerKey}"),
    shape = MaterialTheme.shapes.medium,
    color = MaterialTheme.colorScheme.surfaceVariant.copy(alpha = 0.5f),
  ) {
    Column(Modifier.padding(Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s4)) {
      Row(verticalAlignment = Alignment.CenterVertically) {
        Text(link.label, style = MaterialTheme.typography.titleSmall, modifier = Modifier.weight(1f))
        Text(
          if (section.capped) "${section.count}+" else section.count.toString(),
          style = MaterialTheme.typography.labelLarge,
          color = Contour.colors.muted,
          modifier = Modifier.testTag("feature.related.${link.childLayerKey}.count"),
        )
      }
      if (section.rows.isEmpty()) {
        Text(
          stringResource(if (section.unavailable) R.string.related_unavailable else R.string.related_none),
          style = MaterialTheme.typography.bodySmall,
          color = Contour.colors.muted,
        )
      }
      val shown = if (expanded) section.rows else section.rows.take(RelatedRows.PREVIEW)
      shown.forEach { row ->
        TextButton(
          onClick = { onOpen(row) },
          modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("feature.related.row.${row.globalId}"),
          contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 0.dp, vertical = 4.dp),
        ) {
          Column(Modifier.weight(1f)) {
            Text(
              RelatedRows.title(row.properties) ?: link.recordName,
              style = MaterialTheme.typography.bodyMedium,
              color = MaterialTheme.colorScheme.onSurface,
              maxLines = 1,
            )
            RelatedRows.summary(row, link.summaryField, formatDateTime)?.let {
              Text(it, style = MaterialTheme.typography.bodySmall, color = Contour.colors.muted, maxLines = 1)
            }
          }
          if (row.pending) {
            Text(
              stringResource(R.string.related_unsent),
              style = MaterialTheme.typography.labelMedium,
              color = Contour.colors.warn,
              modifier = Modifier.padding(start = Spacing.s8),
            )
          }
        }
      }
      if (section.rows.size > RelatedRows.PREVIEW) {
        TextButton(
          onClick = { expanded = !expanded },
          modifier = Modifier.heightIn(min = 48.dp).testTag("feature.related.${link.childLayerKey}.more"),
        ) {
          Text(
            if (expanded) stringResource(R.string.related_see_fewer)
            else stringResource(R.string.related_see_all, section.rows.size),
          )
        }
      }
      if (section.canAdd) {
        OutlinedButton(
          onClick = onAdd,
          modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("feature.related.${link.childLayerKey}.add"),
        ) { Text(stringResource(R.string.related_add, RelatedRows.addName(link.recordName, language))) }
      }
    }
  }
}
