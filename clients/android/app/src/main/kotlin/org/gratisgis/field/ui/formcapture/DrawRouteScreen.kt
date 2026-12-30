// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.defaultMinSize
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.launch
import org.gratisgis.field.R
import org.gratisgis.field.feature.capture.Reticle
import org.gratisgis.field.feature.capture.RouteAnswer
import org.gratisgis.field.feature.capture.ShapeAnswer
import org.gratisgis.field.feature.capture.formatMetres
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapController
import org.gratisgis.field.feature.map.MapScreen
import org.gratisgis.field.feature.map.MapSketch

/**
 * A map over the form for a route question: numbered stops in the order of travel and one way of travelling. The person
 * moves the map until the cross is on a stop and taps Add stop (or adds where they stand), then orders or removes stops
 * in the list. Between the stops the map shows a dotted straight line: the portal draws the road after the record is
 * sent, and a route it already drew is shown as that road. Saving never waits for it, and a phone never writes the
 * line. Same layout on iOS.
 */
@Composable
fun DrawRouteScreen(
  viewModel: ShapeHost,
  questionKey: String,
  onDone: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val q = remember(questionKey) { viewModel.question(questionKey) }
  if (q == null || q.type != "route") {
    LaunchedEffect(Unit) { onDone() }
    return
  }
  val storedAnswer = remember(questionKey) { viewModel.answerAt(questionKey) }
  val stored = remember(questionKey) { RouteAnswer.read(storedAnswer) }
  // A stored answer this screen cannot read is kept as it is unless the person plans a new route.
  val unreadable = storedAnswer != null && storedAnswer !is kotlinx.serialization.json.JsonNull && stored == null
  val max = remember(q) { RouteAnswer.maxFor(q.maxWaypoints) }
  val min = remember(q) { RouteAnswer.minFor(q.minWaypoints, max) }
  val offered = remember(q) { RouteAnswer.offered(q.routeProfiles) }

  val controller = remember { MapController() }
  val online by viewModel.online.collectAsStateWithLifecycle()
  val framed by controller.framedFor.collectAsStateWithLifecycle()
  val center by controller.cameraCenter.collectAsStateWithLifecycle()
  val scope = rememberCoroutineScope()
  val context = androidx.compose.ui.platform.LocalContext.current

  // Kept over a rotation (the screen is a saved overlay): the stops as lat, lon pairs in one list of numbers.
  var saved by rememberSaveable(questionKey) {
    mutableStateOf(stored?.stops?.flatMap { listOf(it.lat, it.lon) }?.toDoubleArray() ?: DoubleArray(0))
  }
  var profile by rememberSaveable(questionKey) { mutableStateOf(stored?.profile ?: RouteAnswer.startProfile(q.routeProfile, offered)) }
  var selected by rememberSaveable(questionKey) { mutableStateOf(-1) }
  var note by rememberSaveable(questionKey) { mutableStateOf<String?>(null) }
  var noFix by remember { mutableStateOf(false) }
  var fixNote by remember { mutableStateOf<String?>(null) }

  val stops = remember(saved) { saved.toList().chunked(2).map { LatLon(it[0], it[1]) } }
  fun setStops(next: List<LatLon>) {
    saved = next.flatMap { listOf(it.lat, it.lon) }.toDoubleArray()
  }
  val unchanged = RouteAnswer.sameAs(stored, stops, profile)
  val problem = RouteAnswer.problem(stops, min, max)
  // The road the portal drew shows only while the stops and the way of travelling are the ones it was drawn for.
  val road = if (unchanged) stored?.line else null
  val state = if (unchanged) stored?.state else null
  // Bound once: a property of a class from another module cannot be smart-cast.
  val figures = if (unchanged) stored?.road else null

  fun add(p: LatLon) {
    if (stops.size >= max) {
      note = context.getString(R.string.route_too_many, max)
      return
    }
    note = null
    setStops(stops + LatLon(p.lat, ShapeAnswer.wrapLon(p.lon)))
    selected = stops.size
  }

  fun timeText(seconds: Double): String {
    val (h, m) = RouteAnswer.time(seconds)
    return if (h > 0) context.getString(R.string.route_hours, h, m) else context.getString(R.string.route_minutes, m)
  }

  val start = remember(questionKey) { stops.firstOrNull()?.let { it.lat to it.lon } ?: viewModel.currentLocation() }
  LaunchedEffect(framed) {
    if (framed != null && start != null) controller.centerOn(LatLon(start.first, start.second), controller.focusZoom(13.0))
  }
  LaunchedEffect(saved, selected, road) {
    controller.setSketch(MapSketch.route(stops, road, selected.takeIf { it in stops.indices }))
  }
  DisposableEffect(controller) { onDispose { controller.clearSketch() } }

  Box(modifier.fillMaxSize().testTag("form.route.screen")) {
    MapScreen(
      repository = viewModel.mapRepository,
      online = online,
      preferredCollectionId = viewModel.mapCollectionId,
      controller = controller,
      onLocate = { viewModel.currentLocation()?.let { controller.centerOn(LatLon(it.first, it.second), controller.focusZoom(16.0)) } },
      onBack = { onDone() },
      bottomObstruction = 340.dp,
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
        // What the line is, in words: the road's figures once the portal drew it, else the straight length and why.
        val readout = when {
          stops.size < 2 -> stringResource(R.string.route_no_stops)
          state == RouteAnswer.LineState.Engine && figures != null ->
            stringResource(R.string.route_road_figures, RouteAnswer.length(figures.meters), timeText(figures.seconds))
          else -> stringResource(R.string.route_straight_figures, RouteAnswer.length(RouteAnswer.straightMeters(stops)))
        }
        Text(readout, style = MaterialTheme.typography.titleSmall, modifier = Modifier.testTag("form.route.readout"))
        if (stops.size >= 2 && state != RouteAnswer.LineState.Engine) {
          Text(
            stringResource(if (state == RouteAnswer.LineState.Straight) R.string.route_state_straight else R.string.route_state_pending),
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.testTag("form.route.state"),
          )
        }
        Text(stringResource(R.string.route_hint), style = MaterialTheme.typography.bodySmall)
        if (unreadable && stops.isEmpty()) {
          Text(stringResource(R.string.route_unreadable), style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("form.route.unreadable"))
        }
        when (problem) {
          RouteAnswer.Problem.SamePlace -> Text(stringResource(R.string.route_same_place), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("form.route.problem"))
          RouteAnswer.Problem.TooFew -> if (stops.isNotEmpty()) Text(stringResource(R.string.route_too_few, min), style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("form.route.problem"))
          else -> Unit
        }
        note?.let { Text(it, style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("form.route.note")) }
        fixNote?.let { Text(it, style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("form.route.fixnote")) }
        if (noFix) {
          Text(stringResource(R.string.shape_no_fix), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("form.route.nofix"))
        }
        if (offered.size > 1) {
          Text(stringResource(R.string.route_travel_by), style = MaterialTheme.typography.labelMedium)
          Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            for (p in offered) {
              Row(
                Modifier.selectable(selected = profile == p, role = Role.RadioButton, onClick = { profile = p }).defaultMinSize(minHeight = 48.dp).testTag("form.route.profile.$p"),
                verticalAlignment = Alignment.CenterVertically,
              ) {
                RadioButton(selected = profile == p, onClick = null)
                Text(
                  stringResource(when (p) { "pedestrian" -> R.string.route_pedestrian; "bicycle" -> R.string.route_bicycle; else -> R.string.route_auto }),
                  modifier = Modifier.padding(start = 4.dp, end = 8.dp),
                )
              }
            }
          }
        }
        Column(Modifier.heightIn(max = 150.dp).verticalScroll(rememberScrollState()).testTag("form.route.stops")) {
          stops.forEachIndexed { i, p ->
            val label = stringResource(R.string.route_stop, i + 1)
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(4.dp)) {
              Text(
                label,
                style = if (i == selected) MaterialTheme.typography.titleSmall else MaterialTheme.typography.bodyMedium,
                modifier = Modifier.weight(1f).selectable(selected = i == selected, role = Role.Button, onClick = { selected = i; controller.centerOn(p) }).defaultMinSize(minHeight = 48.dp).padding(top = 12.dp),
              )
              val up = stringResource(R.string.route_move_up, i + 1)
              val down = stringResource(R.string.route_move_down, i + 1)
              val here = stringResource(R.string.route_move_center, i + 1)
              val remove = stringResource(R.string.route_remove, i + 1)
              OutlinedButton(
                onClick = { setStops(RouteAnswer.move(stops, i, i - 1)); selected = i - 1 },
                enabled = i > 0,
                modifier = Modifier.defaultMinSize(minWidth = 48.dp, minHeight = 48.dp).semantics { contentDescription = up }.testTag("form.route.up.$i"),
              ) { Text("\u2191") }
              OutlinedButton(
                onClick = { setStops(RouteAnswer.move(stops, i, i + 1)); selected = i + 1 },
                enabled = i < stops.size - 1,
                modifier = Modifier.defaultMinSize(minWidth = 48.dp, minHeight = 48.dp).semantics { contentDescription = down }.testTag("form.route.down.$i"),
              ) { Text("\u2193") }
              OutlinedButton(
                onClick = { center?.let { c -> controller.snapped(c)?.let { s -> setStops(stops.toMutableList().also { it[i] = LatLon(s.lat, ShapeAnswer.wrapLon(s.lon)) }); selected = i } } },
                enabled = center != null,
                modifier = Modifier.defaultMinSize(minWidth = 48.dp, minHeight = 48.dp).semantics { contentDescription = here }.testTag("form.route.center.$i"),
              ) { Text("\u25CE") }
              OutlinedButton(
                onClick = { setStops(stops.filterIndexed { j, _ -> j != i }); selected = -1; note = null },
                modifier = Modifier.defaultMinSize(minWidth = 48.dp, minHeight = 48.dp).semantics { contentDescription = remove }.testTag("form.route.remove.$i"),
              ) { Text("\u00D7") }
            }
          }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          Button(
            onClick = { fixNote = null; noFix = false; center?.let { c -> controller.snapped(c)?.let { add(it) } } },
            enabled = center != null && stops.size < max,
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.route.add"),
          ) { Text(stringResource(R.string.route_add_stop)) }
          OutlinedButton(
            onClick = {
              scope.launch {
                fixNote = null
                val here = viewModel.here()
                noFix = here == null
                if (here != null) {
                  add(LatLon(here.lat, here.lon))
                  controller.centerOn(LatLon(here.lat, here.lon), controller.focusZoom(16.0))
                  fixNote = when {
                    here.accuracyM == null -> null
                    here.requiredM != null -> context.getString(R.string.buffer_accuracy_loose, formatMetres(here.accuracyM), formatMetres(here.requiredM))
                    else -> context.getString(R.string.buffer_accuracy, formatMetres(here.accuracyM))
                  }
                }
              }
            },
            enabled = stops.size < max,
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.route.here"),
          ) { Text(stringResource(R.string.route_use_location)) }
          OutlinedButton(
            onClick = { saved = DoubleArray(0); selected = -1; note = null; fixNote = null },
            enabled = stops.isNotEmpty(),
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.route.clear"),
          ) { Text(stringResource(R.string.shape_clear_all)) }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          OutlinedButton(
            onClick = { onDone() },
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.route.back"),
          ) { Text(stringResource(android.R.string.cancel)) }
          Button(
            onClick = {
              when {
                // Nothing planned: an answer that was there is cleared, one that could not be read is left alone.
                stops.isEmpty() -> if (!unreadable) viewModel.shapeDrawn(questionKey, null)
                // The same stops and way of travelling the record already holds: leave it as it is (the portal's line stays).
                unchanged -> Unit
                else -> viewModel.shapeDrawn(questionKey, RouteAnswer.toAnswer(stops, profile))
              }
              onDone()
            },
            enabled = stops.isEmpty() || problem == null,
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.route.done"),
          ) { Text(stringResource(R.string.shape_done)) }
        }
      }
    }
  }
}
