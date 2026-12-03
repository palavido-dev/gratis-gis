// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.Spacing

/**
 * Design `1h`: the feature's details over the map. A header with the
 * layer's swatch, name and a "Queued" pill while an edit waits to be
 * sent; the attribute rows; Edit, Move and Delete in the footer.
 */
@Composable
fun FeatureDetailsSheet(
  viewModel: FeatureDetailsViewModel,
  swatch: String?,
  onEdit: () -> Unit,
  onMove: () -> Unit,
  onClose: () -> Unit,
  onDeleted: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val s by viewModel.state.collectAsStateWithLifecycle()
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
          Text(
            stringResource(R.string.details_queued),
            style = MaterialTheme.typography.labelMedium,
            color = Contour.colors.warn,
            modifier = Modifier.testTag("feature.details.queued"),
          )
        }
        TextButton(onClick = onClose, modifier = Modifier.testTag("feature.details.close")) {
          Text(stringResource(R.string.details_close))
        }
      }

      when {
        s.loading -> Text(stringResource(R.string.details_loading))
        s.missing -> Text(stringResource(R.string.details_missing), modifier = Modifier.testTag("feature.details.missing"))
        else -> {
          Column(
            Modifier.heightIn(max = 320.dp).verticalScroll(rememberScrollState()),
          ) {
            s.rows.forEach { row ->
              Row(
                Modifier.fillMaxWidth().padding(vertical = Spacing.s8).testTag("feature.row.${row.id}"),
                horizontalArrangement = Arrangement.SpaceBetween,
              ) {
                Text(row.label, style = MaterialTheme.typography.bodyMedium, color = Contour.colors.muted, modifier = Modifier.weight(1f))
                Text(row.value, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
              }
              HorizontalDivider()
            }
            s.place?.let {
              Row(Modifier.fillMaxWidth().padding(vertical = Spacing.s8), horizontalArrangement = Arrangement.SpaceBetween) {
                Text(stringResource(R.string.details_coordinates), style = MaterialTheme.typography.bodyMedium, color = Contour.colors.muted, modifier = Modifier.weight(1f))
                Text(it, style = MaterialTheme.typography.bodyMedium, fontFamily = FontFamily.Monospace, modifier = Modifier.weight(1f).testTag("feature.details.place"))
              }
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

      if (s.canEdit && !s.loading && !s.missing) {
        Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8), modifier = Modifier.fillMaxWidth()) {
          Button(
            onClick = onEdit,
            enabled = !s.busy,
            modifier = Modifier.weight(1f).testTag("feature.edit"),
          ) { Text(stringResource(R.string.details_edit)) }
          if (s.canMove) {
            OutlinedButton(onClick = onMove, enabled = !s.busy, modifier = Modifier.weight(1f).testTag("feature.move")) {
              Text(stringResource(R.string.details_move))
            }
          }
          OutlinedButton(onClick = viewModel::askDelete, enabled = !s.busy, modifier = Modifier.weight(1f).testTag("feature.delete")) {
            Text(stringResource(R.string.details_delete), color = MaterialTheme.colorScheme.error)
          }
        }
      }
    }
  }

  if (s.confirmDelete) {
    AlertDialog(
      onDismissRequest = viewModel::cancelDelete,
      title = { Text(stringResource(R.string.details_delete_title)) },
      text = { Text(stringResource(R.string.details_delete_body)) },
      confirmButton = {
        TextButton(onClick = { viewModel.delete(onDeleted) }, modifier = Modifier.testTag("feature.delete.confirm")) {
          Text(stringResource(R.string.details_delete), color = MaterialTheme.colorScheme.error)
        }
      },
      dismissButton = {
        TextButton(onClick = viewModel::cancelDelete, modifier = Modifier.testTag("feature.delete.cancel")) {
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
