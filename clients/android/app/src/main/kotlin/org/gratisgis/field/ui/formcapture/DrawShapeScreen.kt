// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.R
import org.gratisgis.field.core.location.GpsBanners
import org.gratisgis.field.device.gnss.StreamKeepAliveHost
import org.gratisgis.field.feature.capture.Geometries
import org.gratisgis.field.feature.capture.Reticle
import org.gratisgis.field.feature.capture.ShapeAnswer
import org.gratisgis.field.feature.capture.StreamPolicy
import org.gratisgis.field.feature.capture.StreamRecorder
import org.gratisgis.field.feature.capture.StreamVerdict
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapController
import org.gratisgis.field.feature.map.MapScreen

/**
 * A map over the form for a path or area question. The person moves the map until the cross is on a point and taps Add
 * point, or adds where they stand, or walks the line and a point is added every few metres. Undo takes the last point
 * back; Clear starts over; Done makes the answer. Backing out keeps the points, and the question then says
 * "Continue drawing". Same layout on iOS.
 */
@Composable
internal fun DrawShapeScreen(
  viewModel: FormCaptureViewModel,
  questionKey: String,
  onDone: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val q = remember(questionKey) { viewModel.question(questionKey) }
  val kind = remember(q) { q?.type?.let { ShapeAnswer.kindOf(it) } }
  if (q == null || kind == null) {
    LaunchedEffect(Unit) { onDone() }
    return
  }
  val area = q.type == "geoshape"
  val controller = remember { MapController() }
  val online by viewModel.online.collectAsStateWithLifecycle()
  val framed by controller.framedFor.collectAsStateWithLifecycle()
  val center by controller.cameraCenter.collectAsStateWithLifecycle()
  val stored = remember(questionKey) { ShapeAnswer.vertices(kind, viewModel.snapshotAnswer(questionKey)) }
  var vertices by remember(questionKey) { mutableStateOf(viewModel.shapeDraft(questionKey) ?: stored) }
  var noFix by remember { mutableStateOf(false) }
  var walking by remember { mutableStateOf(false) }
  val context = LocalContext.current
  val app = context.applicationContext as org.gratisgis.field.FieldApplication

  fun change(next: List<LatLon>) {
    vertices = next
    // Keep what is on the map unless it is the same as what the question already holds.
    viewModel.holdShapeDraft(questionKey, next.takeIf { it != stored })
  }

  // Frame the collection, then go to the shape or where the person is.
  val start = remember(questionKey) { vertices.firstOrNull()?.let { it.lat to it.lon } ?: viewModel.currentLocation() }
  LaunchedEffect(framed) {
    if (framed != null && start != null) controller.centerOn(LatLon(start.first, start.second), controller.focusZoom(17.0))
  }
  LaunchedEffect(vertices, kind) { controller.setSketch(Geometries.sketch(kind, vertices)) }
  DisposableEffect(controller) { onDispose { controller.clearSketch() } }

  // Walking: a point is added from each fix the recorder keeps, until the person stops or leaves.
  val state by viewModel.locationState.collectAsStateWithLifecycle()
  val recorder = remember { StreamRecorder(StreamPolicy()) }
  LaunchedEffect(walking) {
    if (!walking) return@LaunchedEffect
    recorder.reset()
  }
  LaunchedEffect(walking, state.fix) {
    val fix = state.fix ?: return@LaunchedEffect
    if (!walking || !ShapeAnswer.hasRoom(vertices)) return@LaunchedEffect
    if (GpsBanners.isStale(fix, viewModel.nowElapsedMs())) return@LaunchedEffect
    if (recorder.offer(fix, vertices.lastOrNull()) == StreamVerdict.Keep) change(vertices + LatLon(fix.lat, fix.lon))
  }
  DisposableEffect(walking) {
    if (walking) StreamKeepAliveHost.start(app)
    onDispose { if (walking) StreamKeepAliveHost.stop(app) }
  }

  val min = ShapeAnswer.minVertices(kind)
  val full = !ShapeAnswer.hasRoom(vertices)
  val size = ShapeAnswer.measure(kind, vertices)

  Box(modifier.fillMaxSize().testTag("form.shape.screen")) {
    MapScreen(
      repository = viewModel.mapRepository,
      online = online,
      preferredCollectionId = viewModel.mapCollectionId,
      controller = controller,
      onLocate = { viewModel.currentLocation()?.let { controller.centerOn(LatLon(it.first, it.second), controller.focusZoom(18.0)) } },
      onBack = onDone,
      bottomObstruction = 236.dp,
      rememberCamera = false,
      modifier = Modifier.fillMaxSize(),
    )
    Reticle(Modifier.align(Alignment.Center))
    Surface(
      modifier = Modifier.align(Alignment.BottomCenter).fillMaxWidth(),
      color = MaterialTheme.colorScheme.surface,
      tonalElevation = 3.dp,
    ) {
      Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Text(
          buildString {
            append(pluralStringResource(R.plurals.shape_points, vertices.size, vertices.size))
            if (size != null) append(", ").append(size)
            if (vertices.size < min) append(". ").append(stringResource(if (area) R.string.shape_need_area else R.string.shape_need_path))
            if (full) append(". ").append(stringResource(R.string.shape_full))
          },
          style = MaterialTheme.typography.titleSmall,
          modifier = Modifier.testTag("form.shape.readout"),
        )
        Text(
          stringResource(if (walking) R.string.shape_walking else if (area) R.string.shape_hint_area else R.string.shape_hint_path),
          style = MaterialTheme.typography.bodySmall,
        )
        if (noFix) {
          Text(stringResource(R.string.shape_no_fix), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("form.shape.nofix"))
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          Button(
            onClick = { center?.let { c -> controller.snapped(c)?.let { change(vertices + it) } } },
            enabled = center != null && !full && !walking,
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.shape.add"),
          ) { Text(stringResource(R.string.shape_add_point)) }
          OutlinedButton(
            onClick = {
              val here = viewModel.currentLocation()
              noFix = here == null
              if (here != null) {
                change(vertices + LatLon(here.first, here.second))
                controller.centerOn(LatLon(here.first, here.second), controller.focusZoom(18.0))
              }
            },
            enabled = !full && !walking,
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.shape.here"),
          ) { Text(stringResource(R.string.shape_use_location)) }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          OutlinedButton(
            onClick = { walking = !walking; noFix = false },
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.shape.walk"),
          ) { Text(stringResource(if (walking) R.string.shape_walk_stop else R.string.shape_walk)) }
          OutlinedButton(
            onClick = { change(vertices.dropLast(1)) },
            enabled = vertices.isNotEmpty(),
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.shape.undo"),
          ) { Text(stringResource(R.string.shape_undo)) }
          OutlinedButton(
            onClick = { walking = false; change(emptyList()) },
            enabled = vertices.isNotEmpty(),
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.shape.clear"),
          ) { Text(stringResource(R.string.shape_clear_all)) }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          OutlinedButton(
            onClick = { walking = false; onDone() },
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.shape.back"),
          ) { Text(stringResource(android.R.string.cancel)) }
          Button(
            onClick = {
              walking = false
              // An emptied map clears the answer; fewer points than the minimum cannot be one, so Done waits.
              val answer = ShapeAnswer.toAnswer(kind, vertices)
              viewModel.shapeDrawn(questionKey, answer)
              onDone()
            },
            enabled = vertices.isEmpty() || vertices.size >= min,
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.shape.done"),
          ) { Text(stringResource(R.string.shape_done)) }
        }
      }
    }
  }
}
