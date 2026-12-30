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
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import kotlinx.coroutines.launch
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.R
import org.gratisgis.field.feature.capture.Geometries
import org.gratisgis.field.feature.capture.Reticle
import org.gratisgis.field.feature.capture.ShapeAnswer
import org.gratisgis.field.feature.capture.formatMetres
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapController
import org.gratisgis.field.feature.map.MapScreen

/**
 * A map over the form for a path or area question. The person moves the map until the cross is on a point and taps Add
 * point, adds where they stand, or walks the line and a point is added every few metres (the walk is kept by the
 * form, so it goes on with the phone locked). Undo takes the last point
 * back; Clear starts over; Done makes the answer. Backing out keeps the points, and the question then says
 * "Continue drawing". Same layout on iOS.
 */
@Composable
fun DrawShapeScreen(
  viewModel: ShapeHost,
  questionKey: String,
  onDone: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val q = remember(questionKey) { viewModel.question(questionKey) }
  // An area buffer is a point and a distance, on its own screen.
  if (q?.type == "area-buffer") {
    DrawBufferScreen(viewModel, questionKey, onDone, modifier)
    return
  }
  // A route is numbered stops and a way of travelling, on its own screen.
  if (q?.type == "route") {
    DrawRouteScreen(viewModel, questionKey, onDone, modifier)
    return
  }
  // A feature of another layer is chosen from a list, on its own screen.
  if (q?.type == "pick-feature") {
    PickFeatureScreen(viewModel, questionKey, onDone, modifier)
    return
  }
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
  val stored = remember(questionKey) { ShapeAnswer.vertices(kind, viewModel.answerAt(questionKey)) }
  var vertices by remember(questionKey) { mutableStateOf(viewModel.shapeDrafts.get(questionKey) ?: stored) }
  var noFix by remember { mutableStateOf(false) }
  // What was drawn before "Remove the last points" took some off, so the next Undo brings them all back.
  var removed by remember { mutableStateOf<List<LatLon>?>(null) }
  // The position just added with "Add my location" was looser than the requirement: how loose, and what is asked.
  var loose by remember { mutableStateOf<ShapeHere?>(null) }
  val scope = rememberCoroutineScope()

  val walk by viewModel.shapeWalker.state.collectAsStateWithLifecycle()
  val walking = walk.key == questionKey
  val kept by viewModel.shapeDrafts.drafts.collectAsStateWithLifecycle()
  val walker = viewModel.shapeWalker

  fun change(next: List<LatLon>) {
    removed = null
    vertices = next
    // Keep what is on the map unless it is the same as what the question already holds.
    viewModel.shapeDrafts.hold(questionKey, next.takeIf { it != stored })
  }

  // Points a walk adds arrive through the form, which keeps them; the map follows.
  LaunchedEffect(kept[questionKey]) {
    val held = kept[questionKey]
    if (walking && held != null && held != vertices) vertices = held
  }

  // Frame the collection, then go to the shape or where the person is.
  val start = remember(questionKey) { vertices.firstOrNull()?.let { it.lat to it.lon } ?: viewModel.currentLocation() }
  LaunchedEffect(framed) {
    if (framed != null && start != null) controller.centerOn(LatLon(start.first, start.second), controller.focusZoom(17.0))
  }
  LaunchedEffect(vertices, kind) { controller.setSketch(Geometries.sketch(kind, vertices)) }
  DisposableEffect(controller) { onDispose { controller.clearSketch() } }

  fun stopWalk() {
    walker.stop()
    viewModel.shapeDrafts.flush()
  }

  val min = ShapeAnswer.minVertices(kind)
  val full = !ShapeAnswer.hasRoom(vertices)
  val size = ShapeAnswer.measure(kind, vertices)
  val crosses = ShapeAnswer.crossesItself(kind, vertices)
  val noArea = !crosses && ShapeAnswer.enclosesNothing(kind, vertices)
  // Offered only when it takes off a few points (a third at most); a mistake further back needs a corner moved.
  val withoutCrossing = if (crosses) ShapeAnswer.withoutCrossing(kind, vertices)?.takeIf { (vertices.size - it.size) * 3 <= vertices.size } else null

  Box(modifier.fillMaxSize().testTag("form.shape.screen")) {
    MapScreen(
      repository = viewModel.mapRepository,
      online = online,
      preferredCollectionId = viewModel.mapCollectionId,
      controller = controller,
      onLocate = { viewModel.currentLocation()?.let { controller.centerOn(LatLon(it.first, it.second), controller.focusZoom(18.0)) } },
      onBack = { stopWalk(); onDone() },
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
        if (walking) {
          // Say plainly when nothing is being recorded, so nobody walks a line that is not being kept.
          if (walk.waitingForBetterFix) {
            Text(
              stringResource(R.string.shape_walk_waiting, formatMetres(walk.requiredM)),
              style = MaterialTheme.typography.bodySmall,
              color = MaterialTheme.colorScheme.error,
              modifier = Modifier.testTag("form.shape.waiting"),
            )
          }
          if (walk.skipped > 0) {
            Text(pluralStringResource(R.plurals.shape_walk_skipped, walk.skipped, walk.skipped, formatMetres(walk.requiredM)), style = MaterialTheme.typography.bodySmall)
          }
          if (walk.noFix) {
            Text(stringResource(R.string.shape_walk_no_gps), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("form.shape.walknofix"))
          }
          if (!walk.keptAlive) {
            Text(stringResource(R.string.shape_walk_not_kept), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
          }
        } else if (walk.noFix && walk.key == null) {
          Text(stringResource(R.string.shape_walk_no_gps), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("form.shape.walknofix"))
        }
        if (noFix) {
          Text(stringResource(R.string.shape_no_fix), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("form.shape.nofix"))
        }
        if (crosses) {
          Text(stringResource(R.string.shape_crosses), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("form.shape.crosses"))
          if (withoutCrossing != null) {
            val count = vertices.size - withoutCrossing.size
            OutlinedButton(
              onClick = {
                loose = null
                val before = vertices
                change(withoutCrossing)
                removed = before
              },
              modifier = Modifier.fillMaxWidth().heightIn(min = 48.dp).testTag("form.shape.fixcrossing"),
            ) { Text(pluralStringResource(R.plurals.shape_fix_crossing, count, count)) }
          }
        } else if (noArea) {
          Text(stringResource(R.string.shape_no_area), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("form.shape.noarea"))
        }
        loose?.let { l ->
          Text(
            stringResource(R.string.shape_loose_fix, l.accuracyM?.let { formatMetres(it) } ?: "?", formatMetres(l.requiredM ?: 0.0)),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.error,
            modifier = Modifier.testTag("form.shape.loose"),
          )
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          Button(
            onClick = { loose = null; center?.let { c -> controller.snapped(c)?.let { change(vertices + it) } } },
            enabled = center != null && !full && !walking,
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.shape.add"),
          ) { Text(stringResource(R.string.shape_add_point)) }
          OutlinedButton(
            onClick = {
              loose = null
              scope.launch {
                val here = viewModel.here()
                noFix = here == null
                if (here != null) {
                  change(vertices + LatLon(here.lat, here.lon))
                  controller.centerOn(LatLon(here.lat, here.lon), controller.focusZoom(18.0))
                  // A loose position is still added (Undo takes it back), and the screen says how loose it is.
                  loose = here.takeIf { it.requiredM != null }
                }
              }
            },
            enabled = !full && !walking,
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.shape.here"),
          ) { Text(stringResource(R.string.shape_use_location)) }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          OutlinedButton(
            onClick = {
              loose = null
              if (walking) {
                stopWalk()
              } else {
                removed = null
                noFix = false
                walker.start(questionKey, vertices)
              }
            },
            enabled = walking || !full,
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.shape.walk"),
          ) { Text(stringResource(if (walking) R.string.shape_walk_stop else R.string.shape_walk)) }
          OutlinedButton(
            onClick = { loose = null; val back = removed; if (back != null) change(back) else change(vertices.dropLast(1)) },
            enabled = vertices.isNotEmpty() && !walking,
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.shape.undo"),
          ) { Text(stringResource(R.string.shape_undo)) }
          OutlinedButton(
            onClick = { loose = null; change(emptyList()) },
            enabled = vertices.isNotEmpty() && !walking,
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.shape.clear"),
          ) { Text(stringResource(R.string.shape_clear_all)) }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          OutlinedButton(
            onClick = { stopWalk(); onDone() },
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.shape.back"),
          ) { Text(stringResource(android.R.string.cancel)) }
          Button(
            onClick = {
              // An emptied map clears the answer; fewer points than the minimum cannot be one, so Done waits.
              val points = if (walking) viewModel.shapeDrafts.get(questionKey) ?: vertices else vertices
              stopWalk()
              val answer = ShapeAnswer.toAnswer(kind, points)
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
