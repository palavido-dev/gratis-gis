// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.Dp
import org.gratisgis.field.core.design.reportHeight
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.core.location.GpsBanners
import org.gratisgis.field.core.location.LocationSource
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.MapController

/**
 * Moving a vertex of an existing feature, over the map (design `1h`,
 * Edit): the crosshair, a panel with Pick vertex / Move here / My
 * location, and Done. The map's sketch shows the shape and the picked
 * vertex. Put it over the map in the same box as [CaptureOverlay], which
 * keeps the location watch running.
 */
@Composable
fun GeometryEditOverlay(
  viewModel: GeometryEditViewModel,
  location: LocationSource,
  controller: MapController,
  title: String,
  onDone: (MovedGeometry) -> Unit,
  onCancel: () -> Unit,
  modifier: Modifier = Modifier,
  /** The Move panel's height while it is up (zero otherwise), so the map can lift Locate above it. */
  onPanelHeightChange: (Dp) -> Unit = {},
) {
  val ui by viewModel.state.collectAsStateWithLifecycle()
  val loc by location.state.collectAsStateWithLifecycle()
  val onDoneNow by rememberUpdatedState(onDone)
  LaunchedEffect(viewModel) { viewModel.done.collect { onDoneNow(it) } }
  LaunchedEffect(ui.edit) { ui.edit?.let { controller.setSketch(it.sketch()) } ?: controller.clearSketch() }
  // Moving a vertex follows the person: every fix, until the overlay goes.
  DisposableEffect(location) {
    val fast = location.requestFastUpdates()
    onDispose { fast.close() }
  }
  val edit = ui.edit ?: return
  val gpsReady = loc.permissionGranted && loc.fix?.let { !GpsBanners.isStale(it, location.nowElapsedMs()) } == true

  Box(modifier.fillMaxSize()) {
    Reticle(Modifier.align(Alignment.Center))
    Surface(
      modifier = Modifier.align(Alignment.BottomCenter).reportHeight(onPanelHeightChange).fillMaxWidth().padding(Spacing.s12).testTag("move.panel"),
      shape = MaterialTheme.shapes.large,
      color = MaterialTheme.colorScheme.surface,
      tonalElevation = 3.dp,
      shadowElevation = 6.dp,
    ) {
      Column(Modifier.padding(Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
          Column(Modifier.weight(1f)) {
            Text(title, style = MaterialTheme.typography.titleMedium)
            Text(
              hint(edit),
              style = MaterialTheme.typography.bodySmall,
              color = Contour.colors.muted,
              modifier = Modifier.testTag("move.hint"),
            )
          }
          TextButton(onClick = onCancel, modifier = Modifier.testTag("move.cancel")) {
            Text(stringResource(R.string.capture_cancel))
          }
        }
        ProblemLines(ui.problems, ui.notice)
        Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8), modifier = Modifier.fillMaxWidth()) {
          if (edit.kind != GeometryKind.Point) {
            OutlinedButton(
              onClick = { viewModel.pick(controller.cameraCenter.value) },
              enabled = !ui.busy,
              modifier = Modifier.weight(1f).heightIn(min = Spacing.commitButton).testTag("move.pick"),
            ) { Text(stringResource(R.string.move_pick)) }
          }
          Button(
            onClick = { viewModel.moveToCenter(controller.cameraCenter.value) },
            enabled = !ui.busy && edit.selected != null,
            modifier = Modifier.weight(1f).heightIn(min = Spacing.commitButton).testTag("move.here"),
          ) { Text(stringResource(R.string.move_here)) }
          FilledTonalButton(
            onClick = viewModel::moveToFix,
            enabled = !ui.busy && edit.selected != null && gpsReady,
            modifier = Modifier.weight(1f).heightIn(min = Spacing.commitButton).testTag("move.gps"),
          ) { Text(stringResource(R.string.capture_my_location)) }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8), modifier = Modifier.fillMaxWidth()) {
          OutlinedButton(
            onClick = viewModel::startOver,
            enabled = edit.changed && !ui.busy,
            modifier = Modifier.weight(1f).testTag("move.start_over"),
          ) { Text(stringResource(R.string.move_start_over)) }
          Button(
            onClick = viewModel::finish,
            enabled = edit.changed && !ui.busy,
            modifier = Modifier.weight(1f).testTag("move.done"),
          ) { Text(stringResource(R.string.move_done)) }
        }
      }
    }
  }
}

@Composable
private fun hint(edit: VertexEdit): String = when {
  edit.kind == GeometryKind.Point -> stringResource(R.string.move_hint_point)
  edit.selected == null -> stringResource(R.string.move_hint_pick)
  else -> stringResource(R.string.move_hint_picked, edit.selected + 1, edit.vertices.size)
}
