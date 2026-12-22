// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.draftpreview

import android.text.format.DateUtils
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import java.time.Instant
import org.gratisgis.field.R
import org.gratisgis.field.core.design.FieldSheet
import org.gratisgis.field.core.design.SheetSnap
import org.gratisgis.field.core.design.Spacing

/**
 * A draft's place on the map with what it is and its answers, and the choice to carry on with it or throw it
 * away. The map stays visible above it, centred on the draft with its shape drawn, as on iOS.
 */
@Composable
fun DraftPreviewSheet(
  model: DraftPreviewModel,
  onContinue: () -> Unit,
  onDiscard: () -> Unit,
  onClose: () -> Unit,
  onCoveredHeightChange: (Dp) -> Unit,
  modifier: Modifier = Modifier,
) {
  val context = LocalContext.current
  var snap by remember { mutableStateOf(SheetSnap.Half) }
  val stamp = remember(model.draft.updatedAt) {
    runCatching {
      DateUtils.formatDateTime(
        context,
        Instant.parse(model.draft.updatedAt).toEpochMilli(),
        DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_SHOW_TIME or DateUtils.FORMAT_ABBREV_ALL,
      )
    }.getOrDefault(model.draft.updatedAt)
  }
  val layerLabel = model.layerLabel ?: stringResource(R.string.collection_draft_unknown_layer)
  FieldSheet(
    snap = snap,
    onSnapChange = { snap = it },
    handleDescription = stringResource(R.string.draft_preview_handle),
    stateDescription = stringResource(if (snap == SheetSnap.Half) R.string.form_sheet_half else R.string.form_sheet_full),
    modifier = modifier.testTag("draft.preview"),
    halfFraction = 0.4f,
    fullFraction = 0.9f,
    onCoveredHeightChange = onCoveredHeightChange,
    handleTag = "draft.preview.handle",
  ) {
    Column(
      Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(horizontal = Spacing.gutter),
      verticalArrangement = Arrangement.spacedBy(Spacing.s12),
    ) {
      Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.Top) {
        Column(Modifier.weight(1f)) {
          Text(model.headline.ifBlank { layerLabel }, style = MaterialTheme.typography.titleLarge)
          val sub = if (model.headline.isBlank() || model.headline == layerLabel) stamp else "$layerLabel · $stamp"
          Text(sub, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        TextButton(onClick = onClose, modifier = Modifier.testTag("draft.close")) { Text(stringResource(R.string.dl_close)) }
      }
      model.answers.forEach { line ->
        Text(line, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("draft.answer"))
      }
      Button(onClick = onContinue, modifier = Modifier.fillMaxWidth().testTag("draft.continue")) {
        Text(stringResource(R.string.map_continue_record))
      }
      TextButton(onClick = onDiscard, modifier = Modifier.fillMaxWidth().testTag("draft.discard")) {
        Text(stringResource(R.string.collection_draft_discard), color = MaterialTheme.colorScheme.error)
      }
    }
  }
}
