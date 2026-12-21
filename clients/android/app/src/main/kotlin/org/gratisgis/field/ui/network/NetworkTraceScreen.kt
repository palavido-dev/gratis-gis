// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.network

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.Spacing
import java.text.NumberFormat

/**
 * How a valve's record is opened when the trace was started from a collection's map: the valve is a feature of one
 * of that collection's layers, so the map opens its details (where inspection and exercising notes can be added).
 */
class RecordLink(val layers: Set<String>, val open: (dataLayerId: String, layerKey: String, globalId: String) -> Unit)

/** The map of one loaded network, with the trace modes above it and the answer below. */
@Composable
fun NetworkTraceScreen(
  app: FieldApplication,
  networkId: String,
  info: NetworkInfo,
  reloadKey: Boolean,
  modifier: Modifier = Modifier,
  record: RecordLink? = null,
  /** A long press on the hint: switches the developer's load-timings line on or off (not shown to crews). */
  onHintLongPress: () -> Unit = {},
) {
  val geometry by produceState<NetworkGeometry?>(null, networkId, reloadKey) {
    value = try {
      val loader = app.networks.loader()
      withContext(Dispatchers.Default) { loader.readCopy(networkId) { NetworkGeometry.read(it, info.valveLabelField) } }
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      null
    }
  }
  val modes = remember(info.kind) {
    if (info.kind == "water") listOf(TraceMode.ShutOff, TraceMode.Connected) else TraceMode.entries.toList()
  }
  var mode by rememberSaveable(info.kind) { mutableStateOf(if (info.kind == "water") TraceMode.ShutOff else TraceMode.Downstream) }
  var spot by remember { mutableStateOf<Pair<Double, Double>?>(null) }
  var reach by remember { mutableStateOf<Double?>(null) }
  // Valves the crew found stuck at this spot. A new spot starts clean: a valve that would not turn here says nothing about there.
  var broken by remember { mutableStateOf<List<String>>(emptyList()) }
  // Each valve's number for the crew: steady while the same spot and mode are worked, so marking one stuck never renumbers.
  var numbers by remember { mutableStateOf<Map<String, Int>>(emptyMap()) }
  var outcome by remember { mutableStateOf<TraceOutcome?>(null) }
  var busy by remember { mutableStateOf(false) }
  var focus by remember { mutableStateOf<MapFocus?>(null) }
  var focusSerial by remember { mutableIntStateOf(0) }

  // A new tap or mode cancels the one still running, so an old answer never lands on a newer question.
  LaunchedEffect(spot, mode, geometry, broken) {
    val at = spot ?: return@LaunchedEffect
    // The old answer goes at once: a crew must never read it as the answer for the new spot.
    outcome = null
    busy = true
    outcome = try {
      val engine = app.networks.engine()
      if (engine == null) TraceOutcome.Failed else parseTrace(mode, engine.trace(networkId, traceRequest(mode, at.first, at.second, reach, broken)))
    } catch (e: CancellationException) {
      throw e
    } catch (e: Exception) {
      TraceOutcome.Failed
    }
    (outcome as? TraceOutcome.Found)?.let { numbers = nextValveNumbers(numbers, it) }
    busy = false
  }

  val found = outcome as? TraceOutcome.Found
  val geo = geometry
  Column(modifier.fillMaxSize()) {
    Row(
      Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = Spacing.gutter, vertical = Spacing.s8),
      horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
    ) {
      for (m in modes) {
        FilterChip(
          selected = mode == m,
          onClick = { mode = m; numbers = emptyMap() },
          label = { Text(stringResource(modeLabel(m))) },
          modifier = Modifier.testTag("network.mode.${m.wire}"),
        )
      }
    }
    Box(Modifier.weight(1f).fillMaxWidth()) {
      if (geo == null) {
        Row(Modifier.padding(Spacing.gutter), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Spacing.s12)) {
          CircularProgressIndicator()
          Text(stringResource(R.string.network_loading), style = MaterialTheme.typography.bodyLarge)
        }
      } else {
        NetworkMap(
          geometry = geo,
          highlightJson = found?.highlight,
          closeJson = found?.takeIf { it.mode == TraceMode.ShutOff }?.let { closeJson(it.toClose) },
          focus = focus,
          tap = spot,
          onTap = { lat, lon, metres ->
            reach = metres
            broken = emptyList()
            numbers = emptyMap()
            spot = lat to lon
          },
          modifier = Modifier.testTag("network.map"),
        )
      }
    }
    Panel(
      outcome = outcome,
      hasSpot = spot != null,
      busy = busy,
      labels = geo?.valveLabels.orEmpty(),
      broken = broken,
      numbers = numbers,
      onToggleBroken = { id -> broken = if (id in broken) broken - id else broken + id },
      onShow = { v ->
        focusSerial += 1
        focus = MapFocus(v.lat, v.lon, focusSerial)
      },
      // Only a copy that says where the valves live can open one's record.
      onOpenRecord = info.valvesLayer?.let { (layerItem, layerKey) ->
        // Only when the collection holds the valves layer on this phone; otherwise its record cannot open here.
        record?.takeIf { "$layerItem/$layerKey" in it.layers }?.let { r -> { v: TraceValve -> r.open(layerItem, layerKey, v.id) } }
      },
      onHintLongPress = onHintLongPress,
      recordMissing = record != null && info.valvesLayer != null && "${info.valvesLayer.first}/${info.valvesLayer.second}" !in record.layers,
    )
  }
}

private fun modeLabel(m: TraceMode): Int = when (m) {
  TraceMode.ShutOff -> R.string.network_mode_shut_off
  TraceMode.Connected -> R.string.network_mode_connected
  TraceMode.Upstream -> R.string.network_mode_upstream
  TraceMode.Downstream -> R.string.network_mode_downstream
}

/** The valves to close as map points. */
internal fun closeJson(valves: List<TraceValve>): String =
  valves.joinToString(prefix = "{\"type\":\"FeatureCollection\",\"features\":[", postfix = "]}", separator = ",") {
    "{\"type\":\"Feature\",\"geometry\":{\"type\":\"Point\",\"coordinates\":[${it.lon},${it.lat}]},\"properties\":{}}"
  }

@Composable
@OptIn(ExperimentalFoundationApi::class)
private fun Panel(
  outcome: TraceOutcome?,
  hasSpot: Boolean,
  busy: Boolean,
  labels: Map<String, String>,
  broken: List<String>,
  numbers: Map<String, Int>,
  onToggleBroken: (String) -> Unit,
  onShow: (TraceValve) -> Unit,
  onOpenRecord: ((TraceValve) -> Unit)?,
  recordMissing: Boolean = false,
  onHintLongPress: () -> Unit = {},
) {
  Column(Modifier.fillMaxWidth().heightIn(max = 280.dp).padding(horizontal = Spacing.gutter, vertical = Spacing.s8)) {
    if (recordMissing && outcome is TraceOutcome.Found) {
      Text(
        stringResource(R.string.network_records_not_here),
        style = MaterialTheme.typography.bodyMedium,
        color = Contour.colors.muted,
        modifier = Modifier.testTag("network.recordsNotHere"),
      )
    }
    when {
      outcome == null && !hasSpot ->
        Text(
          stringResource(R.string.network_click_hint),
          style = MaterialTheme.typography.bodyLarge,
          modifier = Modifier
            .combinedClickable(onClick = {}, onLongClick = onHintLongPress)
            .testTag("network.hint"),
        )
      outcome == null && busy ->
        Text(stringResource(R.string.network_tracing), style = MaterialTheme.typography.bodyLarge)
      outcome == TraceOutcome.NoPipe ->
        Text(stringResource(R.string.network_no_pipe), style = MaterialTheme.typography.bodyLarge, modifier = Modifier.testTag("network.noPipe"))
      outcome == TraceOutcome.Failed ->
        Text(stringResource(R.string.network_trace_failed), style = MaterialTheme.typography.bodyLarge, modifier = Modifier.testTag("network.traceFailed"))
      outcome is TraceOutcome.Found -> Answer(outcome, labels, broken, numbers, onToggleBroken, onShow, onOpenRecord)
    }
  }
}

@Composable
private fun Answer(
  found: TraceOutcome.Found,
  labels: Map<String, String>,
  broken: List<String>,
  numbers: Map<String, Int>,
  onToggleBroken: (String) -> Unit,
  onShow: (TraceValve) -> Unit,
  onOpenRecord: ((TraceValve) -> Unit)?,
) {
  val km = NumberFormat.getIntegerInstance().format(Math.round(found.lengthMetres))
  val res = LocalContext.current.resources
  fun name(v: TraceValve): String = valveName(res, found, v.id, labels, numbers)
  fun open(v: TraceValve): (() -> Unit)? = onOpenRecord?.let { f -> { f(v) } }
  LazyColumn(Modifier.testTag("network.answer")) {
    item(key = "summary") {
      Text(
        stringResource(R.string.network_summary, found.pipeCount, km),
        style = MaterialTheme.typography.titleMedium,
        modifier = Modifier.padding(bottom = Spacing.s8),
      )
    }
    if (found.mode == TraceMode.ShutOff) {
      item(key = "close-title") {
        Text(stringResource(R.string.network_to_close, found.toClose.size), style = MaterialTheme.typography.titleSmall)
      }
      items(found.toClose, key = { "c-" + it.id }) { v -> ValveRow(name(v), v, onShow, stuck = v.id in broken, onToggleStuck = { onToggleBroken(v.id) }, onOpenRecord = open(v)) }
      if (found.widenedAcross.isNotEmpty()) {
        item(key = "widened-title") { Text(stringResource(R.string.network_widened), style = MaterialTheme.typography.titleSmall) }
        items(found.widenedAcross, key = { "w-" + it.id }) { v ->
          ValveRow(name(v), v, onShow, stuck = v.id in broken, onToggleStuck = if (v.id in broken) ({ onToggleBroken(v.id) }) else null, onOpenRecord = open(v))
        }
      }
      if (found.alreadyClosed.isNotEmpty()) {
        item(key = "closed-title") { Text(stringResource(R.string.network_already_closed), style = MaterialTheme.typography.titleSmall) }
        items(found.alreadyClosed, key = { "a-" + it.id }) { v -> ValveRow(name(v), v, onShow, onOpenRecord = open(v)) }
      }
      if (found.endOfLine.isNotEmpty()) {
        item(key = "end-title") { Text(stringResource(R.string.network_end_of_line), style = MaterialTheme.typography.titleSmall) }
        items(found.endOfLine, key = { "e-" + it.id }) { v -> ValveRow(name(v), v, onShow, onOpenRecord = open(v)) }
      }
      items(found.warnings.size) { i ->
        val w = found.warnings[i]
        val v = valveOf(found, w.valveId) ?: if (w.lon != null && w.lat != null) TraceValve(w.valveId, w.lon!!, w.lat!!) else null
        val who = name(v ?: TraceValve(w.valveId, 0.0, 0.0))
        Row(verticalAlignment = Alignment.CenterVertically) {
          Text(
            when (w) {
              is TraceWarning.Ambiguous -> stringResource(R.string.network_warn_ambiguous, who)
              is TraceWarning.EndOfLineGap -> stringResource(R.string.network_warn_gap, who, String.format(java.util.Locale.getDefault(), "%.1f", w.distanceMetres))
            },
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.error,
            modifier = Modifier.weight(1f).padding(vertical = Spacing.s4),
          )
          if (v != null) TextButton(onClick = { onShow(v) }) { Text(stringResource(R.string.network_show_on_map)) }
        }
      }
      item(key = "not-included") {
        Text(
          stringResource(R.string.network_not_included),
          style = MaterialTheme.typography.bodyMedium,
          color = Contour.colors.muted,
          modifier = Modifier.padding(vertical = Spacing.s8),
        )
      }
    }
  }
}

@Composable
private fun ValveRow(
  title: String,
  valve: TraceValve,
  onShow: (TraceValve) -> Unit,
  stuck: Boolean = false,
  onToggleStuck: (() -> Unit)? = null,
  onOpenRecord: (() -> Unit)? = null,
) {
  Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
    Text(title, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
    TextButton(onClick = { onShow(valve) }) { Text(stringResource(R.string.network_show_on_map)) }
    if (onOpenRecord != null) {
      TextButton(onClick = onOpenRecord, modifier = Modifier.testTag("network.record.${valve.id}")) { Text(stringResource(R.string.network_open_record)) }
    }
    if (onToggleStuck != null) {
      TextButton(onClick = onToggleStuck, modifier = Modifier.testTag("network.stuck.${valve.id}")) {
        Text(stringResource(if (stuck) R.string.network_turns_after_all else R.string.network_wont_turn))
      }
    }
  }
}

private fun valveOf(f: TraceOutcome.Found, id: String): TraceValve? =
  (f.toClose + f.widenedAcross + f.alreadyClosed + f.endOfLine).firstOrNull { it.id == id }

/**
 * What a valve is called to the crew: its own name when the data has one, else its number in the list it
 * appears in. A valve in no list (a warning about one just off the answer) is plain "A valve".
 */
internal fun valveName(res: android.content.res.Resources, f: TraceOutcome.Found, id: String, labels: Map<String, String>, numbers: Map<String, Int>): String {
  labels[id]?.let { return it }
  val n = numbers[id] ?: return res.getString(R.string.network_a_valve)
  return when {
    f.toClose.any { it.id == id } -> res.getString(R.string.network_valve_number, n)
    f.endOfLine.any { it.id == id } -> res.getString(R.string.network_end_valve_number, n)
    f.widenedAcross.any { it.id == id } -> res.getString(R.string.network_stuck_valve_number, n)
    f.alreadyClosed.any { it.id == id } -> res.getString(R.string.network_closed_valve_number, n)
    else -> res.getString(R.string.network_a_valve)
  }
}
