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
import androidx.compose.foundation.lazy.rememberLazyListState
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
import org.gratisgis.field.feature.map.SymbolSwatch
import java.util.concurrent.ConcurrentHashMap

/**
 * What the list remembers while a record's details are open over it, so coming back finds it as it was: the search,
 * the sort, which layers are folded and which row is picked. Lives as long as the map screen, not the sheet.
 */
class RecordsInViewState {
  var query by mutableStateOf("")
  var sort by mutableStateOf<ViewSort>(ViewSort.Distance)
  var picked by mutableStateOf<String?>(null)
  val folded: SnapshotStateList<String> = mutableStateListOf()
  var snap by mutableStateOf(SheetSnap.Half)

  /** Where the map and the list stood before Zoom moved them, so one tap brings them back. Null when nothing was zoomed. */
  var previous by mutableStateOf<PreviousView?>(null)
}

/** The map's camera, and the list's search, sort and picked row, as they were before Zoom. */
class PreviousView(
  val center: LatLon,
  val zoom: Double,
  val bearing: Double,
  val query: String,
  val sort: ViewSort,
  val picked: String?,
)

private suspend fun pause(ms: Long) = withContext(Dispatchers.Default) { delay(ms) }

private fun ivLog(message: String) { android.util.Log.w("InView", message) }

/** One layer as the list sees it: its look, its field list, and (for a downloaded layer) its records, indexed once it is first shown. */
private class LayerInfo(val spec: MapLayerSpec, val fieldsJson: String?)

/** [capped]: there are more than were read. [offlineLive]: a collection not on the phone, and no connection to ask the portal. */
private class Fetched(
  val area: org.gratisgis.field.feature.map.ViewArea,
  val perLayer: List<Pair<LayerInfo, List<IndexedFeature>>>,
  val capped: Boolean = false,
  val offlineLive: Boolean = false,
  /** Every layer asked of the portal failed to answer. */
  val unreachable: Boolean = false,
)

private class InView(
  val records: List<ViewRecord>,
  val total: Int,
  val origin: LatLon,
  val capped: Boolean = false,
  val offlineLive: Boolean = false,
  val unreachable: Boolean = false,
  /** The read this was worked out from. */
  val from: Fetched? = null,
)

/** [from]: the [InView] these rows were worked out from, so a scroll can tell rows of an older read from rows of a newer one. */
private class Listing(val rows: List<ViewRecord>, val distances: Map<String, Double>, val from: InView? = null)

/**
 * The records in the map's view, in a half sheet over the map. A downloaded collection is read from the phone (cached
 * features with this account's unsent edits over them), so it works offline; one that is not downloaded is asked of the
 * portal for the view's box while online. It follows the map as it is moved, lists only the layers that are switched
 * on, and never changes anything: a row is picked out on the map, and Zoom, Details and Navigate act on it. Editing is
 * in Details, which keeps the edit window and the permission checks in one place.
 */
@Composable
fun RecordsInViewSheet(
  app: FieldApplication,
  collectionId: String,
  controller: MapController,
  state: RecordsInViewState,
  onOpen: (FeatureRef) -> Unit,
  onClose: () -> Unit,
  onCoveredHeightChange: (Dp) -> Unit,
  modifier: Modifier = Modifier,
) {
  val c = Contour.colors
  val density = LocalDensity.current
  var coveredPx by remember { mutableIntStateOf(0) }
  // Every edit, move, delete and new capture on the map calls refreshLayer; that is when the phone is read again.
  val refreshes by controller.layerRefreshes.collectAsStateWithLifecycle()
  val online by app.connectivity.online.collectAsStateWithLifecycle()

  // Which layers there are and their field lists: small, read once. Records are read only for layers that are shown.
  val layers by produceState<List<LayerInfo>?>(null, collectionId) {
    value = withContext(Dispatchers.IO) {
      val specs = runCatching { app.mapRepository.layerSpecs(collectionId) }.getOrDefault(emptyMap())
      specs.values.map { spec ->
        val row = runCatching { app.db.layers().get(collectionId, spec.dataLayerId, spec.layerKey) }.getOrNull()
        // A layer with a form is summarised by what the form asks, the same answers the details sheet lists.
        val schema = row?.boundFormItemId?.let { id -> runCatching { app.db.forms().get(id)?.schemaJson }.getOrNull() }
        LayerInfo(spec, RecordsInView.formFields(schema) ?: row?.fieldsJson)
      }
    }
  }
  // A collection not on this phone (or another account's copy) has no records here: the portal is asked instead.
  val live by produceState<Boolean?>(null, collectionId) {
    value = withContext(Dispatchers.IO) {
      val row = app.db.collections().get(collectionId)
      val account = app.accountScope()
      row != null && account != null && !(row.downloadedAt != null && account.ownsCollection(row))
    }
  }
  val indexes = remember(collectionId, refreshes) { ConcurrentHashMap<String, List<IndexedFeature>>() }
  val cache = remember(collectionId, refreshes, live) { ConcurrentHashMap<String, ViewRecord>() }

  val stops by controller.cameraStops.collectAsStateWithLifecycle()
  val visibleIds by controller.visibleLayers.collectAsStateWithLifecycle()
  // The receiver reports every second; the list moves on only when the phone has moved some way.
  val hereRaw = rememberHere(app)
  var here by remember { mutableStateOf<LatLon?>(null) }
  LaunchedEffect(hereRaw) {
    val now = hereRaw
    val before = here
    if (now == null || before == null || RecordsInView.metres(now, before) > 10.0) here = now
  }

  // What the view holds, read when the map stops moving (the phone's records, or the portal's for a live collection).
  // Not keyed on the phone's position: a moving receiver must not ask the portal again for the same view.
  val fetched by produceState<Fetched?>(null, layers, live, online, visibleIds, stops, coveredPx, refreshes) {
    val all = layers ?: run { ivLog("read waits: layers not loaded"); return@produceState }
    val isLive = live ?: run { ivLog("read waits: live flag not loaded"); return@produceState }
    val startedAt = System.currentTimeMillis()
    ivLog("read start: live=$isLive online=$online visible=${visibleIds.size} stops=$stops covered=$coveredPx refreshes=$refreshes")
    try {
    // Waited on a real clock: a delay on the composition clock is virtual under a Compose test and never came back there.
    pause(if (isLive) 400 else 120)
    // The map answers on the main thread only (under a Compose test the composition clock may run elsewhere). The map may not have a size or a projection yet when the sheet opens; ask again for a few seconds rather than wait for a camera move that may never come.
    var found = withContext(Dispatchers.Main.immediate) { controller.viewArea(coveredPx) }
    var tries = 0
    while (found == null && tries < 40) {
      pause(250)
      tries += 1
      found = withContext(Dispatchers.Main.immediate) { controller.viewArea(coveredPx) }
    }
    val area = found ?: run {
      ivLog("read gave up: no view area after $tries tries (covered=$coveredPx): ${controller.viewAreaProblem}")
      return@produceState
    }
    if (isLive && !online) {
      ivLog("read done: live but offline")
      value = Fetched(area, emptyList(), offlineLive = true)
      return@produceState
    }
    val perLayer = ArrayList<Pair<LayerInfo, List<IndexedFeature>>>()
    var capped = false
    var failed = 0
    var asked = 0
    for (layer in all) {
      if (layer.spec.id !in visibleIds) continue
      if (isLive) {
        asked += 1
        val texts = withContext(Dispatchers.IO) { liveFeatureTexts(app, collectionId, layer.spec, area) }
        if (texts == null) { failed += 1; continue }
        capped = capped || texts.second
        perLayer += layer to RecordsInView.index(layer.spec.id, texts.first)
      } else {
        val features = indexes[layer.spec.id] ?: withContext(Dispatchers.IO) {
          RecordsInView.index(layer.spec.id, runCatching { app.mapRepository.layerFeatureTexts(collectionId, layer.spec) }.getOrDefault(emptyList()))
        }.also { indexes[layer.spec.id] = it }
        perLayer += layer to features
      }
    }
    value = Fetched(area, perLayer, capped = capped, unreachable = asked > 0 && failed == asked)
    ivLog("read done in ${System.currentTimeMillis() - startedAt} ms: layers=${perLayer.size} features=${perLayer.sumOf { it.second.size }} failed=$failed")
    } finally {
      // A read that was replaced by a newer one never reaches "read done": this line says how often that happens.
      if (value == null) ivLog("read ended without a result after ${System.currentTimeMillis() - startedAt} ms")
    }
  }

  // Which of those are in the view and nearest the phone; this is the part the position moves.
  val inView by produceState<InView?>(null, fetched, here) {
    val f = fetched ?: return@produceState
    val origin = here ?: f.area.center
    val t0 = System.currentTimeMillis()
    value = withContext(Dispatchers.Default) {
      var total = 0
      val picked = ArrayList<Pair<LayerInfo, IndexedFeature>>()
      for ((layer, features) in f.perLayer) {
        val found = RecordsInView.inView(features, f.area, origin)
        total += found.total
        for (x in found.features) picked += layer to x
      }
      val kept = if (picked.size <= RecordsInView.MAX_ROWS) picked
      else picked.sortedBy { (_, x) -> RecordsInView.metres(origin, LatLon(x.centerLat, x.centerLon)) }.take(RecordsInView.MAX_ROWS)
      val rows = kept.mapNotNull { (layer, x) ->
        val key = "${x.layerId}/${x.globalId}:${x.featureJson.hashCode()}"
        cache[key] ?: RecordsInView.record(x, layer.spec.dataLayerId, layer.spec.layerKey, layer.fieldsJson, layer.spec.title, { p -> RelatedRows.title(p, layer.fieldsJson) })
          ?.also { cache[key] = it }
      }
      InView(rows, total, origin, capped = f.capped, offlineLive = f.offlineLive, unreachable = f.unreachable, from = f)
    }
    ivLog("in-view done in ${System.currentTimeMillis() - t0} ms: total=${value?.total} rows=${value?.records?.size}")
  }

  val specs = remember(layers) { layers.orEmpty().associate { it.spec.id to it.spec } }
  val layerOrder = remember(layers) { layers.orEmpty().map { it.spec.id } }
  val shown = inView
  // Search, sort and the nearest-vertex distances are worked out off the main thread.
  val listing by produceState(Listing(emptyList(), emptyMap()), shown, state.query, state.sort, here) {
    val s = shown ?: return@produceState
    val o = here
    value = withContext(Dispatchers.Default) {
      val dist = if (o == null) emptyMap() else s.records.associate { r -> r.id to distanceTo(o, r) }
      val matches = RecordsInView.search(s.records, state.query)
      Listing(RecordsInView.sorted(matches, state.sort) { r -> dist[r.id] ?: distanceTo(s.origin, r) }, dist, s)
    }
  }
  val rows = listing.rows
  val listScroll = rememberLazyListState()
  // After "Back to the previous view" the list scrolls to the row that was picked once the earlier rows are back.
  // It waits for the read of the restored view (a newer [fetched] than when Back was tapped); until then the rows are the zoomed-in ones.
  var scrollBackTo by remember { mutableStateOf<String?>(null) }
  var scrollAfter by remember { mutableStateOf<Fetched?>(null) }
  var scrollFallback by remember { mutableStateOf(false) }
  LaunchedEffect(scrollBackTo) {
    scrollFallback = false
    if (scrollBackTo != null) { delay(4000); scrollFallback = true }
  }
  val distances = listing.distances
  val groups = remember(rows, layerOrder) { RecordsInView.grouped(rows, layerOrder) }
  LaunchedEffect(rows, groups, scrollBackTo, scrollFallback) {
    val id = scrollBackTo ?: return@LaunchedEffect
    // The camera may not have moved (nothing new is read): after a moment the current rows will do.
    if (!scrollFallback && listing.from?.from === scrollAfter) return@LaunchedEffect
    if (rows.none { it.id == id }) return@LaunchedEffect
    var index = 0
    for ((layerId, list) in groups) {
      if (groups.size > 1) index += 1
      if (layerId in state.folded) continue
      val at = list.indexOfFirst { it.id == id }
      if (at >= 0) { listScroll.scrollToItem(index + at); break }
      index += list.size
    }
    scrollBackTo = null
  }
  val sortFields = remember(layers) { RecordsInView.sortableFields(layers.orEmpty().map { it.fieldsJson }) }

  // The picked row is outlined on the map; Details and the others hide this sheet, and bring the outline back.
  val pickedRecord = rows.firstOrNull { it.id == state.picked }
  LaunchedEffect(pickedRecord?.id) {
    val r = pickedRecord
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
          if (shown == null) stringResource(R.string.inview_loading) else stringResource(R.string.inview_count, "%,d".format(shown.total) + (if (shown.capped) "+" else "")),
          style = MaterialTheme.typography.titleLarge,
          modifier = Modifier.testTag("inview.count"),
        )
        if (shown != null && (shown.capped || shown.total > shown.records.size)) {
          Text(
            if (shown.total > shown.records.size) stringResource(R.string.inview_capped, "%,d".format(shown.records.size)) else stringResource(R.string.inview_capped_live),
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

    val before = state.previous
    if (before != null) {
      TextButton(
        onClick = {
          controller.restoreCamera(before.center, before.zoom, before.bearing)
          state.query = before.query
          state.sort = before.sort
          state.picked = before.picked
          scrollAfter = fetched
          scrollBackTo = before.picked
          state.previous = null
        },
        modifier = Modifier.padding(horizontal = Spacing.s8).heightIn(min = Spacing.touchTarget).testTag("inview.back"),
      ) {
        FieldIcon(FieldIcons.arrowLeft, null, tint = MaterialTheme.colorScheme.primary)
        Text(stringResource(R.string.inview_back), maxLines = 1, overflow = TextOverflow.Ellipsis)
      }
    }

    when {
      shown == null -> Unit
      rows.isEmpty() -> Text(
        stringResource(
          when {
            shown.offlineLive -> R.string.inview_offline_live
            shown.unreachable -> R.string.inview_unreachable
            state.query.isNotBlank() && shown.records.isNotEmpty() -> R.string.inview_no_match
            else -> R.string.inview_empty
          },
        ),
        style = MaterialTheme.typography.bodyLarge,
        modifier = Modifier.padding(Spacing.gutter).testTag("inview.empty"),
      )
      else -> LazyColumn(Modifier.weight(1f, fill = false).testTag("inview.list"), state = listScroll) {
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
              val picked = r.id == state.picked
              RecordRow(
                record = r,
                spec = specs[r.layerId],
                away = distances[r.id]?.let { Measure.formatLength(it) },
                picked = picked,
                onPick = { state.picked = if (picked) null else r.id },
                onZoom = {
                  // The first Zoom keeps the view it left, so a second Zoom still goes back to where the person began.
                  if (state.previous == null) {
                    controller.cameraCenter.value?.let { at ->
                      state.previous = PreviousView(at, controller.zoom.value, controller.bearing.value, state.query, state.sort, state.picked)
                    }
                  }
                  controller.fitBounds(r.bbox)
                },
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

/**
 * The layer's features inside [area] from the portal, for a collection not on the phone: the Feature texts, and whether
 * there were more than one page holds. Null when the portal does not answer (the layer is left out, not the whole list).
 */
private suspend fun liveFeatureTexts(app: FieldApplication, collectionId: String, spec: MapLayerSpec, area: org.gratisgis.field.feature.map.ViewArea): Pair<List<String>, Boolean>? {
  val client = app.portal ?: return null
  return try {
    // The client's own limit for this call is none (it serves whole downloads); a list wants an answer in seconds.
    val text = kotlinx.coroutines.withTimeoutOrNull(25_000) {
      client.getLayerGeoJson(
        spec.dataLayerId, spec.layerKey,
        bbox = listOf(area.west, area.south, area.east, area.north),
        limit = RecordsInView.MAX_ROWS,
        dataCollectionId = collectionId,
      )
    } ?: return null
    val body = kotlinx.serialization.json.Json.parseToJsonElement(text) as? kotlinx.serialization.json.JsonObject ?: return null
    val features = (body["features"] as? kotlinx.serialization.json.JsonArray).orEmpty().map { it.toString() }
    val more = (body["nextCursor"] as? kotlinx.serialization.json.JsonPrimitive)?.let { it !is kotlinx.serialization.json.JsonNull && it.content.isNotEmpty() } == true
    features to more
  } catch (e: kotlinx.coroutines.CancellationException) {
    throw e
  } catch (e: Throwable) {
    null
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
