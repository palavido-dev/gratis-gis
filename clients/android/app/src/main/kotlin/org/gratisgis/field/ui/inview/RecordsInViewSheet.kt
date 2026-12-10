// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.inview

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.SnapshotStateList
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.FieldIcon
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.FieldSheet
import org.gratisgis.field.core.design.SheetSnap
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.feature.capture.Measure
import org.gratisgis.field.feature.capture.Navigation
import org.gratisgis.field.feature.capture.VertexEdit
import org.gratisgis.field.feature.map.IndexedFeature
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapController
import org.gratisgis.field.feature.map.MapLayerSpec
import org.gratisgis.field.feature.map.MapSketch
import org.gratisgis.field.feature.map.RecordSymbols
import org.gratisgis.field.feature.map.RecordsInView
import org.gratisgis.field.feature.map.ViewRecord
import org.gratisgis.field.feature.map.ViewSort
import org.gratisgis.field.feature.sync.RelatedRows
import org.gratisgis.field.ui.details.FeatureMode
import org.gratisgis.field.ui.details.FeatureRef
import org.gratisgis.field.ui.recent.SymbolSwatch
import java.util.concurrent.ConcurrentHashMap

/**
 * What the list remembers while a record's details are open over it, so coming back finds it as it was: the search,
 * the sort, which layers are folded and which row is picked. Lives as long as the map screen, not the sheet.
 */
class RecordsInViewState {
  var query by mutableStateOf("")
  var sort by mutableStateOf<ViewSort>(ViewSort.Distance)
  var selected by mutableStateOf<String?>(null)
  val folded: SnapshotStateList<String> = mutableStateListOf()
  var snap by mutableStateOf(SheetSnap.Half)
}

/** One layer's records on this phone, indexed by where they are. */
private class LayerIndex(val spec: MapLayerSpec, val fieldsJson: String?, val features: List<IndexedFeature>)

private class InView(val records: List<ViewRecord>, val total: Int, val origin: LatLon)

/**
 * The records in the map's view, in a half sheet over the map. It reads the phone only (cached features with this
 * account's unsent edits over them), so it works offline; it follows the map as it is moved, shows only the layers
 * that are switched on, and never changes anything: a row is picked out on the map, and Zoom, Details and Navigate
 * act on it. Editing is in Details, which keeps the edit window and the permission checks in one place.
 */
@Composable
fun RecordsInViewSheet(
  app: FieldApplication,
  collectionId: String,
  controller: MapController,
  state: RecordsInViewState,
  /** Changes when something was edited or added, so the list reads the phone again. */
  refreshKey: Int,
  onOpen: (FeatureRef) -> Unit,
  onClose: () -> Unit,
  onCoveredHeightChange: (Dp) -> Unit,
  modifier: Modifier = Modifier,
) {
  val c = Contour.colors
  val density = LocalDensity.current
  var coveredPx by remember { mutableIntStateOf(0) }

  // Every layer's records on the phone, read once (and again after an edit), off the main thread.
  val layers by produceState<List<LayerIndex>?>(null, collectionId, refreshKey) {
    value = withContext(Dispatchers.IO) {
      val specs = runCatching { app.mapRepository.layerSpecs(collectionId) }.getOrDefault(emptyMap())
      specs.values.map { spec ->
        val fields = runCatching { app.db.layers().get(collectionId, spec.dataLayerId, spec.layerKey)?.fieldsJson }.getOrNull()
        val texts = runCatching { app.mapRepository.layerFeatureTexts(collectionId, spec) }.getOrDefault(emptyList())
        LayerIndex(spec, fields, RecordsInView.index(spec.id, texts))
      }
    }
  }
  val cache = remember(layers) { ConcurrentHashMap<String, ViewRecord>() }

  val stops by controller.cameraStops.collectAsStateWithLifecycle()
  val visibleIds by controller.visibleLayers.collectAsStateWithLifecycle()
  val here = rememberHere(app)

  // The map's view (less what the sheet covers), looked at again a moment after it stops moving.
  val inView by produceState<InView?>(null, layers, visibleIds, stops, coveredPx, here, refreshKey) {
    val all = layers ?: return@produceState
    delay(120)
    val area = controller.viewArea(coveredPx) ?: return@produceState
    val origin = here ?: area.center
    value = withContext(Dispatchers.Default) {
      var total = 0
      val picked = ArrayList<Pair<LayerIndex, IndexedFeature>>()
      for (layer in all) {
        if (layer.spec.id !in visibleIds) continue
        val found = RecordsInView.inView(layer.features, area, origin)
        total += found.total
        for (f in found.features) picked += layer to f
      }
      val kept = if (picked.size <= RecordsInView.MAX_ROWS) picked
      else picked.sortedBy { (_, f) -> RecordsInView.metres(origin, LatLon(f.centerLat, f.centerLon)) }.take(RecordsInView.MAX_ROWS)
      val rows = kept.mapNotNull { (layer, f) ->
        val key = "${f.layerId}/${f.globalId}:${f.featureJson.hashCode()}"
        cache[key] ?: RecordsInView.record(f, layer.spec.dataLayerId, layer.spec.layerKey, layer.fieldsJson, layer.spec.title, { p -> RelatedRows.title(p, layer.fieldsJson) })
          ?.also { cache[key] = it }
      }
      InView(rows, total, origin)
    }
  }

  val specs = remember(layers) { layers.orEmpty().associate { it.spec.id to it.spec } }
  val layerOrder = remember(layers) { layers.orEmpty().map { it.spec.id } }
  val shown = inView
  val distances = remember(shown, here) {
    val o = here
    if (shown == null || o == null) emptyMap() else shown.records.associate { r -> r.id to distanceTo(o, r) }
  }
  val rows = remember(shown, state.query, state.sort, here) {
    val s = shown ?: return@remember emptyList<ViewRecord>()
    val matches = RecordsInView.search(s.records, state.query)
    val origin = s.origin
    RecordsInView.sorted(matches, state.sort) { r -> distances[r.id] ?: distanceTo(origin, r) }
  }
  val groups = remember(rows, layerOrder) { RecordsInView.grouped(rows, layerOrder) }
  val sortFields = remember(layers) { RecordsInView.sortableFields(layers.orEmpty().map { it.fieldsJson }) }

  // The picked row is outlined on the map; Details and the others hide this sheet, and bring the outline back.
  val selectedRecord = rows.firstOrNull { it.id == state.selected }
  LaunchedEffect(selectedRecord?.id) {
    val r = selectedRecord
    if (r == null) controller.clearSketch()
    else {
      val shape = VertexEdit.of(r.geometry)
      controller.setSketch(
        if (shape != null) MapSketch.editing(shape.kind, shape.vertices, null) else MapSketch.points(listOf(r.center)),
      )
    }
  }
  DisposableEffect(Unit) { onDispose { controller.clearSketch() } }

  FieldSheet(
    snap = state.snap,
    onSnapChange = { state.snap = it },
    handleDescription = stringResource(R.string.inview_handle),
    stateDescription = stringResource(if (state.snap == SheetSnap.Half) R.string.form_sheet_half else R.string.form_sheet_full),
    modifier = modifier.testTag("inview.sheet"),
    halfFraction = 0.5f,
    fullFraction = 0.92f,
    onCoveredHeightChange = { dp ->
      coveredPx = with(density) { dp.roundToPx() }
      onCoveredHeightChange(dp)
    },
    handleTag = "inview.handle",
  ) {
    Row(
      Modifier.fillMaxWidth().padding(start = Spacing.gutter, end = Spacing.s4),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Column(Modifier.weight(1f)) {
        Text(
          if (shown == null) stringResource(R.string.inview_loading) else stringResource(R.string.inview_count, "%,d".format(shown.total)),
          style = MaterialTheme.typography.titleLarge,
          modifier = Modifier.testTag("inview.count"),
        )
        if (shown != null && shown.total > shown.records.size) {
          Text(
            stringResource(R.string.inview_capped, "%,d".format(shown.records.size)),
            style = MaterialTheme.typography.bodyMedium,
            color = c.muted,
            modifier = Modifier.testTag("inview.capped"),
          )
        }
      }
      IconButton(onClick = onClose, modifier = Modifier.size(Spacing.touchTarget).testTag("inview.close")) {
        FieldIcon(FieldIcons.close, stringResource(R.string.inview_close))
      }
    }

    Row(
      Modifier.fillMaxWidth().padding(horizontal = Spacing.gutter, vertical = Spacing.s8),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
    ) {
      OutlinedTextField(
        value = state.query,
        onValueChange = { state.query = it },
        singleLine = true,
        placeholder = { Text(stringResource(R.string.inview_search)) },
        leadingIcon = { FieldIcon(FieldIcons.search, null) },
        trailingIcon = {
          if (state.query.isNotEmpty()) {
            IconButton(onClick = { state.query = "" }, modifier = Modifier.testTag("inview.search.clear")) {
              FieldIcon(FieldIcons.close, stringResource(R.string.inview_clear))
            }
          }
        },
        modifier = Modifier.weight(1f).testTag("inview.search"),
      )
      var sortOpen by remember { mutableStateOf(false) }
      val sortLabel = sortLabel(state.sort, sortFields)
      Column {
        TextButton(
          onClick = { sortOpen = true },
          modifier = Modifier.heightIn(min = Spacing.touchTarget).testTag("inview.sort"),
        ) {
          Text(stringResource(R.string.inview_sort, sortLabel), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        DropdownMenu(expanded = sortOpen, onDismissRequest = { sortOpen = false }) {
          val choose = { s: ViewSort -> state.sort = s; sortOpen = false }
          DropdownMenuItem(text = { Text(stringResource(R.string.inview_sort_distance)) }, onClick = { choose(ViewSort.Distance) }, modifier = Modifier.testTag("inview.sort.distance"))
          DropdownMenuItem(text = { Text(stringResource(R.string.inview_sort_edited)) }, onClick = { choose(ViewSort.Edited) }, modifier = Modifier.testTag("inview.sort.edited"))
          DropdownMenuItem(text = { Text(stringResource(R.string.inview_sort_title)) }, onClick = { choose(ViewSort.Title) }, modifier = Modifier.testTag("inview.sort.title"))
          for ((name, label) in sortFields) {
            DropdownMenuItem(text = { Text(label) }, onClick = { choose(ViewSort.Field(name)) }, modifier = Modifier.testTag("inview.sort.field.$name"))
          }
        }
      }
    }
    HorizontalDivider(color = c.border)

    when {
      shown == null -> Unit
      rows.isEmpty() -> Text(
        stringResource(
          when {
            layers.orEmpty().all { it.features.isEmpty() } -> R.string.inview_none_on_phone
            state.query.isNotBlank() && shown.records.isNotEmpty() -> R.string.inview_no_match
            else -> R.string.inview_empty
          },
        ),
        style = MaterialTheme.typography.bodyLarge,
        modifier = Modifier.padding(Spacing.gutter).testTag("inview.empty"),
      )
      else -> LazyColumn(Modifier.weight(1f, fill = false).testTag("inview.list")) {
        for ((layerId, list) in groups) {
          val spec = specs[layerId]
          val folded = layerId in state.folded
          if (groups.size > 1) {
            item(key = "h:$layerId") {
              Row(
                Modifier
                  .fillMaxWidth()
                  .heightIn(min = Spacing.touchTarget)
                  .background(c.surface2)
                  .clickable(role = Role.Button) { if (folded) state.folded.remove(layerId) else state.folded.add(layerId) }
                  .padding(horizontal = Spacing.gutter)
                  .semantics { contentDescription = "${spec?.title.orEmpty()}, ${list.size}" }
                  .testTag("inview.group.$layerId"),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
              ) {
                FieldIcon(if (folded) FieldIcons.chevronRight else FieldIcons.chevronDown, null, tint = MaterialTheme.colorScheme.primary)
                Text(spec?.title.orEmpty(), style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f), maxLines = 1, overflow = TextOverflow.Ellipsis)
                Text("%,d".format(list.size), style = MaterialTheme.typography.labelLarge, color = c.muted)
              }
            }
          }
          if (!folded) {
            items(list, key = { it.id }) { r ->
              val picked = r.id == state.selected
              RecordRow(
                record = r,
                spec = specs[r.layerId],
                away = distances[r.id]?.let { Measure.formatLength(it) },
                picked = picked,
                onPick = { state.selected = if (picked) null else r.id },
                onZoom = { controller.fitBounds(r.bbox) },
                onDetails = { onOpen(refOf(collectionId, r, specs[r.layerId], FeatureMode.Details)) },
                onNavigate = { onOpen(refOf(collectionId, r, specs[r.layerId], FeatureMode.Navigate)) },
              )
              HorizontalDivider(color = c.border)
            }
          }
        }
      }
    }
  }
}

private fun refOf(collectionId: String, r: ViewRecord, spec: MapLayerSpec?, mode: FeatureMode) = FeatureRef(
  collectionId = collectionId,
  dataLayerId = r.dataLayerId,
  layerKey = r.layerKey,
  globalId = r.globalId,
  mode = mode,
  swatch = spec?.paint?.swatchColor(spec.kind),
)

/** Straight line metres from [from] to the nearest part of [r]: its nearest vertex or edge, or the point itself. */
private fun distanceTo(from: LatLon, r: ViewRecord): Double {
  val at = Navigation.target(r.geometry, from) ?: r.center
  return Navigation.distanceMetres(from, at)
}

@Composable
private fun sortLabel(sort: ViewSort, fields: List<Pair<String, String>>): String = when (sort) {
  ViewSort.Distance -> stringResource(R.string.inview_sort_distance)
  ViewSort.Edited -> stringResource(R.string.inview_sort_edited)
  ViewSort.Title -> stringResource(R.string.inview_sort_title)
  is ViewSort.Field -> fields.firstOrNull { it.first == sort.name }?.second ?: sort.name
}

@Composable
private fun RecordRow(
  record: ViewRecord,
  spec: MapLayerSpec?,
  away: String?,
  picked: Boolean,
  onPick: () -> Unit,
  onZoom: () -> Unit,
  onDetails: () -> Unit,
  onNavigate: () -> Unit,
) {
  val c = Contour.colors
  val symbol = remember(record, spec) { spec?.let { RecordSymbols.of(it, record.properties) } }
  Column(
    Modifier
      .fillMaxWidth()
      .background(if (picked) c.surface2 else androidx.compose.ui.graphics.Color.Transparent)
      .testTag("inview.row.${record.globalId}"),
  ) {
    Row(
      Modifier
        .fillMaxWidth()
        .heightIn(min = 64.dp)
        .clickable(role = Role.Button, onClick = onPick)
        .padding(horizontal = Spacing.gutter, vertical = Spacing.s8),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(Spacing.s12),
    ) {
      SymbolSwatch(symbol)
      Column(Modifier.weight(1f)) {
        Text(record.title, style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (record.extras.isNotEmpty()) {
          Text(
            record.extras.joinToString("  ·  "),
            style = MaterialTheme.typography.bodyMedium,
            color = c.muted,
            maxLines = 2,
            overflow = TextOverflow.Ellipsis,
          )
        }
      }
      if (away != null) {
        Text(away, style = MaterialTheme.typography.labelLarge, color = c.muted, modifier = Modifier.testTag("inview.away.${record.globalId}"))
      }
    }
    if (picked) {
      Row(
        Modifier.fillMaxWidth().padding(start = Spacing.gutter, end = Spacing.gutter, bottom = Spacing.s12),
        horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
      ) {
        FilledTonalButton(onClick = onZoom, modifier = Modifier.weight(1f).heightIn(min = Spacing.touchTarget).testTag("inview.zoom")) {
          Text(stringResource(R.string.inview_zoom), maxLines = 1)
        }
        FilledTonalButton(onClick = onDetails, modifier = Modifier.weight(1f).heightIn(min = Spacing.touchTarget).testTag("inview.details")) {
          Text(stringResource(R.string.inview_details), maxLines = 1)
        }
        FilledTonalButton(onClick = onNavigate, modifier = Modifier.weight(1f).heightIn(min = Spacing.touchTarget).testTag("inview.navigate")) {
          Text(stringResource(R.string.details_navigate), maxLines = 1)
        }
      }
    }
  }
}

/** The phone's last position, null without permission or a fresh fix. The map already runs the receiver; this only reads it. */
@Composable
private fun rememberHere(app: FieldApplication): LatLon? {
  val loc by app.locationSource.state.collectAsStateWithLifecycle()
  val fix = loc.fix?.takeIf { loc.permissionGranted }
  return remember(fix) {
    Navigation.liveFix(fix, app.locationSource.nowElapsedMs())?.let { LatLon(it.lat, it.lon) }
  }
}
