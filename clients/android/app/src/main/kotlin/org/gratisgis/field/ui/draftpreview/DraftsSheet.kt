// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.draftpreview

import android.text.format.DateUtils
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
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import java.time.Instant
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.Spacing

/**
 * The drafts of the collection on the map, from the drafts button in the map's header (as on iOS). A draft with a
 * place opens its preview on the map; one without (a record on a table) opens its form.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun DraftsSheet(
  drafts: List<DraftPreviewModel>,
  onOpen: (DraftPreviewModel) -> Unit,
  onDiscard: (DraftPreviewModel) -> Unit,
  onDismiss: () -> Unit,
) {
  val context = LocalContext.current
  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Contour.colors.surface1) {
    Column(Modifier.padding(bottom = Spacing.s16).testTag("map.drafts_sheet")) {
      Text(
        stringResource(R.string.collection_drafts_title),
        style = MaterialTheme.typography.titleMedium,
        modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s8),
      )
      LazyColumn(Modifier.heightIn(max = 480.dp)) {
        items(drafts, key = { it.draft.id }) { m ->
          val layerLabel = m.layerLabel ?: stringResource(R.string.collection_draft_unknown_layer)
          val stamp = runCatching {
            DateUtils.formatDateTime(
              context,
              Instant.parse(m.draft.updatedAt).toEpochMilli(),
              DateUtils.FORMAT_SHOW_DATE or DateUtils.FORMAT_SHOW_TIME or DateUtils.FORMAT_ABBREV_ALL,
            )
          }.getOrDefault(m.draft.updatedAt)
          val headline = m.headline.ifBlank { layerLabel }
          val sub = listOfNotNull(layerLabel.takeIf { it != headline }, stamp).joinToString(" · ")
          Row(
            Modifier.fillMaxWidth().heightIn(min = Spacing.touchTarget).padding(start = Spacing.gutter),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
          ) {
            Column(Modifier.weight(1f).clickable { onOpen(m) }.padding(vertical = Spacing.s8).testTag("map.draft_row")) {
              Text(headline, style = MaterialTheme.typography.bodyLarge, maxLines = 2)
              Text(sub, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            TextButton(onClick = { onDiscard(m) }, modifier = Modifier.testTag("map.draft_discard")) {
              Text(stringResource(R.string.collection_draft_discard), color = MaterialTheme.colorScheme.error)
            }
          }
        }
      }
    }
  }
}
