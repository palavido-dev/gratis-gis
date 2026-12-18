// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.Spacing

/**
 * The confirm step after a point is captured at the GPS fix (when the collection asks for it): the map
 * shows the point under the crosshair; Save keeps it, Move here puts it at the crosshair after a pan.
 */
@Composable
fun ConfirmLocationPanel(
  problems: List<GeometryProblem>,
  notice: CaptureNotice?,
  busy: Boolean,
  onSave: () -> Unit,
  onMoveHere: () -> Unit,
  onCancel: () -> Unit,
  modifier: Modifier = Modifier,
) {
  Surface(
    modifier = modifier.fillMaxWidth().padding(Spacing.s12).testTag("confirm.panel"),
    shape = MaterialTheme.shapes.large,
    color = MaterialTheme.colorScheme.surface,
    tonalElevation = 3.dp,
    shadowElevation = 6.dp,
  ) {
    Column(Modifier.padding(Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.weight(1f)) {
          Text(stringResource(R.string.confirm_title), style = MaterialTheme.typography.titleMedium)
          Text(
            stringResource(R.string.confirm_hint),
            style = MaterialTheme.typography.bodySmall,
            color = Contour.colors.muted,
          )
        }
        TextButton(onClick = onCancel, modifier = Modifier.testTag("confirm.cancel")) {
          Text(stringResource(R.string.confirm_cancel))
        }
      }
      ProblemLines(problems, notice)
      Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8), modifier = Modifier.fillMaxWidth()) {
        OutlinedButton(
          onClick = onMoveHere,
          enabled = !busy,
          modifier = Modifier.weight(1f).heightIn(min = Spacing.commitButton).testTag("confirm.move"),
        ) { Text(stringResource(R.string.confirm_move)) }
        Button(
          onClick = onSave,
          enabled = !busy,
          modifier = Modifier.weight(1f).heightIn(min = Spacing.commitButton).testTag("confirm.save"),
        ) { Text(stringResource(R.string.confirm_save)) }
      }
    }
  }
}
