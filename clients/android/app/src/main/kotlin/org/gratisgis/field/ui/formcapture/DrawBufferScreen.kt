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
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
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
import androidx.compose.ui.focus.onFocusChanged
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import java.util.Locale
import kotlinx.coroutines.launch
import org.gratisgis.field.R
import org.gratisgis.field.feature.capture.BufferAnswer
import org.gratisgis.field.feature.capture.Measure
import org.gratisgis.field.feature.capture.Reticle
import org.gratisgis.field.feature.capture.ShapeAnswer
import org.gratisgis.field.feature.capture.formatMetres
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapController
import org.gratisgis.field.feature.map.MapScreen
import org.gratisgis.field.feature.map.MapSketch

/**
 * A map over the form for an area buffer question: one point and how far the area reaches around it. The person moves
 * the map until the cross is on the point and taps Set point (or uses where they stand), then sets the distance with the
 * slider or by typing it (metres or feet, by the phone's region). The circle drawn is a preview; the portal draws the saved
 * area when the record is saved. Same layout on iOS.
 */
@Composable
fun DrawBufferScreen(
  viewModel: ShapeHost,
  questionKey: String,
  onDone: () -> Unit,
  modifier: Modifier = Modifier,
) {
  val q = remember(questionKey) { viewModel.question(questionKey) }
  if (q == null || q.type != "area-buffer") {
    LaunchedEffect(Unit) { onDone() }
    return
  }
  val storedAnswer = remember(questionKey) { viewModel.answerAt(questionKey) }
  val stored = remember(questionKey) { BufferAnswer.read(storedAnswer) }
  // A stored answer this screen cannot read (a distance of 0 or less, say) is kept as it is unless the person places a new one.
  val unreadable = storedAnswer != null && storedAnswer !is kotlinx.serialization.json.JsonNull && stored == null
  val limit = remember(q) { BufferAnswer.maxFor(q.maxDistanceMeters) }
  val locked = remember(q) { BufferAnswer.lockedMeters(q.lockDistance, q.defaultDistanceMeters, q.maxDistanceMeters) }
  val imperial = remember { Measure.systemFor(Locale.getDefault()) == Measure.System.Imperial }

  val controller = remember { MapController() }
  val online by viewModel.online.collectAsStateWithLifecycle()
  val framed by controller.framedFor.collectAsStateWithLifecycle()
  val center by controller.cameraCenter.collectAsStateWithLifecycle()
  val scope = rememberCoroutineScope()

  // Kept over a rotation (the screen is a saved overlay): NaN means no point yet.
  var lat by rememberSaveable(questionKey) { mutableStateOf(stored?.point?.lat ?: Double.NaN) }
  var lon by rememberSaveable(questionKey) { mutableStateOf(stored?.point?.lon ?: Double.NaN) }
  var meters by rememberSaveable(questionKey) { mutableStateOf(stored?.meters ?: BufferAnswer.startFor(q.defaultDistanceMeters, limit)) }
  var text by rememberSaveable(questionKey) { mutableStateOf(BufferAnswer.shown(meters, imperial)) }
  var note by rememberSaveable(questionKey) { mutableStateOf<String?>(null) }
  // The distance box is read when the person leaves it (or presses Done on the keyboard), never on each key.
  var edited by remember { mutableStateOf(false) }
  var noFix by remember { mutableStateOf(false) }
  var fixNote by remember { mutableStateOf<String?>(null) }

  val point = if (lat.isNaN() || lon.isNaN()) null else LatLon(lat, lon)
  val buffer = point?.let { BufferAnswer.Buffer(it, meters) }
  val cannotDraw = buffer != null && BufferAnswer.cannotDraw(buffer.point, buffer.meters)
  val context = androidx.compose.ui.platform.LocalContext.current

  fun say(m: Double) = BufferAnswer.about(m)

  fun setMeters(m: Double) {
    meters = m
    text = BufferAnswer.shown(m, imperial)
  }

  // Placing the point (the cross, a position, or again after Clear) keeps the distance unless the question fixes it or
  // lowered its maximum: then the distance becomes what it allows, and the screen says so.
  fun place(p: LatLon) {
    val placed = BufferAnswer.placement(meters, locked, limit)
    note = when (placed.note) {
      BufferAnswer.Note.Locked -> context.getString(R.string.buffer_changed_locked, say(placed.meters))
      BufferAnswer.Note.AtMost -> context.getString(R.string.buffer_at_most, say(placed.meters))
      null -> null
    }
    setMeters(placed.meters)
    lat = p.lat
    lon = ShapeAnswer.wrapLon(p.lon)
  }

  fun settleText() {
    if (!edited) return
    edited = false
    val typed = BufferAnswer.parseDistance(text, imperial, limit)
    if (typed == null) {
      text = BufferAnswer.shown(meters, imperial)
      note = context.getString(R.string.buffer_bad_distance)
      return
    }
    setMeters(typed.meters)
    note = when {
      !typed.clamped -> null
      typed.meters >= limit -> context.getString(R.string.buffer_at_most, say(limit))
      else -> context.getString(R.string.buffer_at_least, say(typed.meters))
    }
  }

  // Frame the collection, then go to the area or where the person is.
  val start = remember(questionKey) { point?.let { it.lat to it.lon } ?: viewModel.currentLocation() }
  LaunchedEffect(framed) {
    if (framed != null && start != null) controller.centerOn(LatLon(start.first, start.second), controller.focusZoom(15.0))
  }
  LaunchedEffect(lat, lon, meters) {
    val b = buffer
    controller.setSketch(if (b == null) MapSketch.points(emptyList()) else MapSketch.circle(b.point, BufferAnswer.previewRing(b)))
  }
  DisposableEffect(controller) { onDispose { controller.clearSketch() } }

  Box(modifier.fillMaxSize().testTag("form.buffer.screen")) {
    MapScreen(
      repository = viewModel.mapRepository,
      online = online,
      preferredCollectionId = viewModel.mapCollectionId,
      controller = controller,
      onLocate = { viewModel.currentLocation()?.let { controller.centerOn(LatLon(it.first, it.second), controller.focusZoom(16.0)) } },
      onBack = { onDone() },
      bottomObstruction = 300.dp,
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
          if (buffer != null) stringResource(R.string.buffer_about, say(buffer.meters)) else stringResource(R.string.buffer_no_point),
          style = MaterialTheme.typography.titleSmall,
          modifier = Modifier.testTag("form.buffer.readout"),
        )
        Text(stringResource(R.string.buffer_hint), style = MaterialTheme.typography.bodySmall)
        if (unreadable && buffer == null) {
          Text(stringResource(R.string.buffer_unreadable), style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("form.buffer.unreadable"))
        }
        if (cannotDraw) {
          Text(
            stringResource(R.string.buffer_cannot_draw),
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.error,
            modifier = Modifier.testTag("form.buffer.cannotdraw"),
          )
        }
        note?.let { Text(it, style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("form.buffer.note")) }
        fixNote?.let { Text(it, style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("form.buffer.fixnote")) }
        if (noFix) {
          Text(stringResource(R.string.shape_no_fix), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error, modifier = Modifier.testTag("form.buffer.nofix"))
        }
        if (locked == null) {
          Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
            Slider(
              value = BufferAnswer.sliderOf(meters, limit),
              onValueChange = { setMeters(BufferAnswer.metersAt(it, limit, imperial)); note = null },
              modifier = Modifier.weight(1f).testTag("form.buffer.slider"),
            )
            OutlinedTextField(
              value = text,
              onValueChange = { text = it; edited = true },
              singleLine = true,
              label = { Text(stringResource(R.string.buffer_distance, stringResource(if (imperial) R.string.buffer_unit_ft else R.string.buffer_unit_m))) },
              keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal, imeAction = ImeAction.Done),
              keyboardActions = KeyboardActions(onDone = { settleText() }),
              modifier = Modifier.width(150.dp).onFocusChanged { if (!it.isFocused) settleText() }.testTag("form.buffer.distance"),
            )
          }
        } else {
          Text(stringResource(R.string.buffer_locked), style = MaterialTheme.typography.bodySmall)
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          Button(
            onClick = { fixNote = null; noFix = false; center?.let { c -> controller.snapped(c)?.let { place(it) } } },
            enabled = center != null,
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.buffer.set"),
          ) { Text(stringResource(R.string.buffer_set_point)) }
          OutlinedButton(
            onClick = {
              scope.launch {
                fixNote = null
                val here = viewModel.here()
                noFix = here == null
                if (here != null) {
                  place(LatLon(here.lat, here.lon))
                  controller.centerOn(LatLon(here.lat, here.lon), controller.focusZoom(16.0))
                  fixNote = when {
                    here.accuracyM == null -> null
                    here.requiredM != null -> context.getString(R.string.buffer_accuracy_loose, formatMetres(here.accuracyM), formatMetres(here.requiredM))
                    else -> context.getString(R.string.buffer_accuracy, formatMetres(here.accuracyM))
                  }
                }
              }
            },
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.buffer.here"),
          ) { Text(stringResource(R.string.buffer_use_location)) }
          OutlinedButton(
            onClick = { lat = Double.NaN; lon = Double.NaN; note = null; fixNote = null },
            enabled = point != null,
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.buffer.clear"),
          ) { Text(stringResource(R.string.shape_clear_all)) }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
          OutlinedButton(
            onClick = { onDone() },
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.buffer.back"),
          ) { Text(stringResource(android.R.string.cancel)) }
          Button(
            onClick = {
              settleText()
              val final = if (lat.isNaN() || lon.isNaN()) null else BufferAnswer.Buffer(LatLon(lat, lon), meters)
              when {
                // Nothing placed: an answer that was there is cleared, one that could not be read is left alone.
                final == null -> if (!unreadable) viewModel.shapeDrawn(questionKey, null)
                // The same point and distance the record already holds: leave it as it is (the portal's polygon stays).
                stored != null && stored.point == final.point && stored.meters == final.meters -> Unit
                else -> viewModel.shapeDrawn(questionKey, BufferAnswer.toAnswer(final))
              }
              onDone()
            },
            enabled = !cannotDraw,
            modifier = Modifier.weight(1f).heightIn(min = 48.dp).testTag("form.buffer.done"),
          ) { Text(stringResource(R.string.shape_done)) }
        }
      }
    }
  }
}
