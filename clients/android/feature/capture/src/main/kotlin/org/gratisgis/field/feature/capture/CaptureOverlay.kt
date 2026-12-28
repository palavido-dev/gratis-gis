// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.capture

import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.Canvas
import org.gratisgis.field.core.design.SheetSnap
import org.gratisgis.field.core.design.FieldSheet
import org.gratisgis.field.feature.map.LegendMark
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.material3.OutlinedTextField
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.delay
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.AddFab
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.fieldSwitchColors
import org.gratisgis.field.core.design.FieldTone
import org.gratisgis.field.core.design.LocalHandedness
import org.gratisgis.field.core.design.ThumbStackBottom
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.core.design.StatusChip
import org.gratisgis.field.core.design.headerBottom
import org.gratisgis.field.core.design.reportHeight
import org.gratisgis.field.core.location.GpsBand
import org.gratisgis.field.core.location.GpsBanner
import org.gratisgis.field.core.location.GpsBanners
import org.gratisgis.field.core.location.LocationPermissions
import org.gratisgis.field.core.location.LocationSource
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapController
import java.util.Locale

/**
 * The locate button's request, from the map to the capture overlay,
 * which owns the permission prompt and the location watch.
 */
class LocateRequest {
  var count by mutableIntStateOf(0)
    private set

  fun trigger() {
    count++
  }
}

/**
 * Everything the Map tab draws for capture (designs 1d and 1e): the GPS
 * banner, the add button, the layer picker, the reticle and the panel
 * with the commit buttons. It also keeps the map's sketch and device
 * dot in step with what has been placed and where the fix is.
 *
 * Put it over the map, in the same box. The map under it is never
 * covered except by the controls themselves.
 */
@Composable
fun CaptureOverlay(
  viewModel: CaptureViewModel,
  location: LocationSource,
  controller: MapController,
  locateRequest: LocateRequest,
  onPlaced: (PlacedFeature) -> Unit,
  modifier: Modifier = Modifier,
  /** Tapping the GPS banner while it has a fix (or is waiting for one) opens the Location screen. */
  onOpenLocation: (() -> Unit)? = null,
  /** False while something else (moving a vertex) owns the map: the add button hides. */
  showAdd: Boolean = true,
  /** How far a panel across the bottom (the utility network trace) lifts the add button above it. */
  addLift: Dp = 0.dp,
  /** The placement panel's height while it is up (zero otherwise), so the map can lift Locate above it. */
  onPanelHeightChange: (Dp) -> Unit = {},
) {
  val ui by viewModel.state.collectAsStateWithLifecycle()
  val loc by location.state.collectAsStateWithLifecycle()
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  val onPlacedNow by rememberUpdatedState(onPlaced)

  // Foreground only (D9): watch while the screen is on top and started.
  DisposableEffect(lifecycle, location) {
    val observer = LifecycleEventObserver { _, event ->
      when (event) {
        Lifecycle.Event.ON_START -> location.start()
        Lifecycle.Event.ON_STOP -> location.stop()
        else -> Unit
      }
    }
    lifecycle.addObserver(observer)
    onDispose {
      lifecycle.removeObserver(observer)
      location.stop()
    }
  }

  // The fast rate only while a feature is being placed (averaging needs every fix); idle, the phone's GPS is read slowly.
  val placing = ui.phase != CapturePhase.Idle
  DisposableEffect(location, placing) {
    val fast = if (placing) location.requestFastUpdates() else null
    onDispose { fast?.close() }
  }

  LaunchedEffect(viewModel) { viewModel.placed.collect { onPlacedNow(it) } }

  // A line or polygon left unfinished by a closed or killed app: carry on or let it go.
  val resumable by viewModel.resumable.collectAsStateWithLifecycle()
  val opening by viewModel.openCollection.collectAsStateWithLifecycle()
  val layerGone by viewModel.layerGone.collectAsStateWithLifecycle()
  // Offered on any collection, naming the one it belongs to. A shape saved before collections were
  // recorded is offered only where its layer is.
  val offered = resumable?.let { cp ->
    val here = ui.templates.firstOrNull { it.id == cp.templateId }
    if (here != null || cp.collectionId != null) cp to here else null
  }
  if (offered != null && ui.phase == CapturePhase.Idle && opening == null) {
    val (cp, here) = offered
    AlertDialog(
      onDismissRequest = {},
      title = { Text(stringResource(R.string.capture_resume_title)) },
      text = {
        if (layerGone && here == null) {
          Text(stringResource(R.string.capture_resume_layer_gone, cp.collectionName ?: ""))
        } else if (here != null) {
          Text(stringResource(R.string.capture_resume_body, here.label, cp.vertices.size))
        } else {
          Text(stringResource(R.string.capture_resume_body_elsewhere, cp.collectionName ?: "", cp.vertices.size))
        }
      },
      confirmButton = {
        TextButton(onClick = viewModel::resume, modifier = Modifier.testTag("capture.resume.yes")) {
          Text(stringResource(R.string.capture_resume_yes))
        }
      },
      dismissButton = {
        TextButton(onClick = viewModel::discardResumable, modifier = Modifier.testTag("capture.resume.no")) {
          Text(stringResource(R.string.capture_resume_no))
        }
      },
      modifier = Modifier.testTag("capture.resume"),
    )
  }
  LaunchedEffect(ui.sketch) { ui.sketch?.let(controller::setSketch) ?: controller.clearSketch() }
  LaunchedEffect(loc.fix, loc.permissionGranted) {
    controller.setDeviceLocation(if (loc.permissionGranted) loc.fix?.let { LatLon(it.lat, it.lon) } else null)
  }

  // The permission prompt, behind our own explanation.
  var rationale by remember { mutableStateOf(false) }
  var pendingLocate by remember { mutableStateOf(false) }
  val context = LocalContext.current
  val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) { result ->
    location.refreshPermission()
    location.start()
    // Declined, or only "Approximate": do not jump to the fix if it is allowed later.
    if (result[android.Manifest.permission.ACCESS_FINE_LOCATION] != true) pendingLocate = false
  }
  fun askPermission() {
    rationale = true
  }
  // Settings are opened only after saying why: the jump out of the app
  // should not be a surprise.
  var settingsRationale by remember { mutableStateOf(false) }
  fun openSettings() {
    runCatching {
      context.startActivity(
        android.content.Intent(
          android.provider.Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
          android.net.Uri.fromParts("package", context.packageName, null),
        ).addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK),
      )
    }
  }

  // Locate: centre on the fix, asking for permission first when needed.
  var handledLocate by remember { mutableIntStateOf(locateRequest.count) }
  LaunchedEffect(locateRequest.count) {
    if (locateRequest.count == handledLocate) return@LaunchedEffect
    handledLocate = locateRequest.count
    val st = location.state.value
    when {
      st.permissionGranted -> pendingLocate = true
      st.approximateOnly -> settingsRationale = true
      else -> askPermission()
    }
  }
  LaunchedEffect(pendingLocate, loc.fix) {
    val fix = loc.fix
    if (pendingLocate && fix != null && !GpsBanners.isStale(fix, location.nowElapsedMs())) {
      pendingLocate = false
      controller.centerOn(LatLon(fix.lat, fix.lon), zoom = controller.focusZoom(LOCATE_ZOOM))
    }
  }

  // The banner ages: a fix that stops coming turns into "waiting".
  val now by produceState(location.nowElapsedMs(), location, loc.fix) {
    while (true) {
      value = location.nowElapsedMs()
      delay(1000)
    }
  }
  val banner = GpsBanners.of(loc, now)

  Box(modifier.fillMaxSize()) {
    GpsPill(
      banner = banner,
      onClick = {
        when (banner) {
          GpsBanner.NoPermission -> askPermission()
          GpsBanner.ApproximateOnly -> settingsRationale = true
          else -> onOpenLocation?.invoke()
        }
      },
      // Kept clear of the zoom column at the right, whatever the text says.
      modifier = Modifier.align(Alignment.TopCenter).padding(top = headerBottom() + Spacing.s8, start = PILL_SIDE_CLEARANCE, end = PILL_SIDE_CLEARANCE),
    )

    when (ui.phase) {
      CapturePhase.Idle ->
        if (ui.templates.isNotEmpty() && showAdd) {
          AddFab(
            icon = FieldIcons.plus,
            description = stringResource(R.string.capture_add),
            onClick = viewModel::start,
            modifier = Modifier
              .align(LocalHandedness.current.stackCorner)
              .padding(start = Spacing.s16, end = Spacing.s16, top = ThumbStackBottom, bottom = ThumbStackBottom + addLift)
              .testTag("capture.add"),
          )
        }
      CapturePhase.PickTemplate -> TemplatePicker(ui.templates, viewModel::choose, viewModel::cancel)
      CapturePhase.Placing -> {
        val snap by controller.snap.collectAsStateWithLifecycle()
        DisposableEffect(controller) {
          controller.tapToPlace = true
          onDispose { controller.tapToPlace = false }
        }
        // A line or polygon being drawn is snappable too, bar its last vertex and edge.
        val drawingLine = ui.template?.kind.let { it == GeometryKind.Line || it == GeometryKind.Polygon }
        LaunchedEffect(controller, ui.vertices, drawingLine) { controller.setDrawing(if (drawingLine) ui.vertices else emptyList()) }
        DisposableEffect(controller) { onDispose { controller.setDrawing(emptyList()) } }
        Reticle(Modifier.align(Alignment.Center), snapped = snap != null)
        if (ui.confirming) {
          // The collection asks to see a point captured at the fix: the map shows it, then Save or nudge it.
          LaunchedEffect(Unit) { ui.vertices.firstOrNull()?.let { controller.centerOn(it, controller.focusZoom(CONFIRM_ZOOM)) } }
          ConfirmLocationPanel(
            problems = ui.problems,
            notice = ui.notice,
            busy = ui.busy,
            onSave = viewModel::confirmSave,
            onMoveHere = { viewModel.confirmMoveTo(controller.cameraCenter.value) },
            onCancel = viewModel::confirmDiscard,
            modifier = Modifier.align(Alignment.BottomCenter).reportHeight(onPanelHeightChange),
          )
        } else PlacementPanel(
          ui = ui,
          banner = banner,
          onReticle = { viewModel.placeAtReticle(controller.snapped(controller.cameraCenter.value)) },
          viewModel = viewModel,
          modifier = Modifier.align(Alignment.BottomCenter).reportHeight(onPanelHeightChange),
        )
      }
    }

    ui.accuracyWarning?.let { w ->
      AlertDialog(
        onDismissRequest = viewModel::waitForBetterFix,
        title = { Text(stringResource(R.string.capture_accuracy_title)) },
        text = {
          Text(
            stringResource(
              R.string.capture_accuracy_body,
              w.fix.accuracyM?.let { formatMetres(it) } ?: "?",
              formatMetres(w.requiredM),
            ),
          )
        },
        confirmButton = {
          TextButton(onClick = viewModel::waitForBetterFix, modifier = Modifier.testTag("capture.accuracy.wait")) {
            Text(stringResource(R.string.capture_accuracy_wait))
          }
        },
        dismissButton = {
          TextButton(onClick = viewModel::captureAnyway, modifier = Modifier.testTag("capture.accuracy.anyway")) {
            Text(stringResource(R.string.capture_accuracy_anyway))
          }
        },
        modifier = Modifier.testTag("capture.accuracy"),
      )
    }

    if (settingsRationale) {
      AlertDialog(
        onDismissRequest = { settingsRationale = false },
        title = { Text(stringResource(R.string.capture_settings_title)) },
        text = { Text(stringResource(R.string.capture_settings_body)) },
        confirmButton = {
          TextButton(
            onClick = {
              settingsRationale = false
              openSettings()
            },
            modifier = Modifier.testTag("capture.settings.open"),
          ) { Text(stringResource(R.string.capture_settings_open)) }
        },
        dismissButton = {
          TextButton(onClick = { settingsRationale = false }, modifier = Modifier.testTag("capture.settings.not_now")) {
            Text(stringResource(R.string.capture_permission_not_now))
          }
        },
        modifier = Modifier.testTag("capture.settings"),
      )
    }

    if (rationale) {
      AlertDialog(
        onDismissRequest = { rationale = false },
        title = { Text(stringResource(R.string.capture_permission_title)) },
        text = { Text(stringResource(R.string.capture_permission_body)) },
        confirmButton = {
          TextButton(
            onClick = {
              rationale = false
              pendingLocate = true
              launcher.launch(LocationPermissions.REQUEST)
            },
            modifier = Modifier.testTag("capture.permission.continue"),
          ) { Text(stringResource(R.string.capture_permission_continue)) }
        },
        dismissButton = {
          TextButton(onClick = { rationale = false }, modifier = Modifier.testTag("capture.permission.not_now")) {
            Text(stringResource(R.string.capture_permission_not_now))
          }
        },
        modifier = Modifier.testTag("capture.permission"),
      )
    }
  }
}

private const val LOCATE_ZOOM = 17.0

/** The map comes to this zoom (at least) so a captured point can be judged against what is around it. */
private const val CONFIRM_ZOOM = 19.0

/** Each side of the GPS pill: the zoom column's width plus its margin and a gap, so the pill never covers it. */
private val PILL_SIDE_CLEARANCE = Spacing.mapControl + 24.dp

@Composable
fun GpsPill(banner: GpsBanner, onClick: () -> Unit, modifier: Modifier = Modifier) {
  val (tone, text) = when (banner) {
    GpsBanner.NoPermission -> FieldTone.Warn to stringResource(R.string.capture_gps_no_permission)
    GpsBanner.ApproximateOnly -> FieldTone.Warn to stringResource(R.string.capture_gps_approximate)
    GpsBanner.Off -> FieldTone.Danger to stringResource(R.string.capture_gps_off)
    GpsBanner.WaitingForFix -> FieldTone.Warn to stringResource(R.string.capture_gps_waiting)
    is GpsBanner.Accuracy -> {
      val tone = when (banner.band) {
        GpsBand.Excellent, GpsBand.Good -> FieldTone.Success
        GpsBand.Fair, GpsBand.Unknown -> FieldTone.Warn
        GpsBand.Poor -> FieldTone.Danger
      }
      val metres = banner.metres?.let { formatMetres(it) }
      val word = when (banner.band) {
        GpsBand.Excellent -> stringResource(R.string.capture_band_excellent)
        GpsBand.Good -> stringResource(R.string.capture_band_good)
        GpsBand.Fair -> stringResource(R.string.capture_band_fair)
        GpsBand.Poor -> stringResource(R.string.capture_band_poor)
        GpsBand.Unknown -> null
      }
      // The source (the phone's GPS or the receiver's name), the accuracy and a word for how good that is.
      // With a receiver the accuracy comes first and its (often long) name last, so only the name is ever cut off.
      val withWord = when {
        metres != null && banner.receiver != null && word != null ->
          stringResource(R.string.capture_gps_receiver_band, banner.receiver!!.name, metres, word)
        metres != null && banner.receiver != null ->
          stringResource(R.string.capture_gps_receiver, banner.receiver!!.name, metres)
        else -> {
          val label = if (metres == null) stringResource(R.string.capture_gps_accuracy_unknown) else stringResource(R.string.capture_gps_accuracy, metres)
          if (word != null) stringResource(R.string.capture_gps_with_band, label, word) else label
        }
      }
      tone to withWord
    }
  }
  StatusChip(
    label = text,
    tone = tone,
    icon = FieldIcons.locateFixed,
    modifier = modifier.testTag("capture.gps_banner"),
    onClick = onClick,
  )
}

/** The pin's colour while it would snap to a feature: magenta reads on light and dark basemaps, as on the web. */
val SnapMarker = Color(0xFFD946EF)

/** The design's reticle: white outer ring, accent inner ring and dot, four ticks. Never takes touches. */
@Composable
fun Reticle(modifier: Modifier = Modifier, snapped: Boolean = false) {
  val accent = if (snapped) SnapMarker else MaterialTheme.colorScheme.primary
  val description = stringResource(R.string.capture_reticle)
  Canvas(modifier.size(72.dp).testTag("capture.reticle").semantics { contentDescription = description }) {
    val c = Offset(size.width / 2, size.height / 2)
    val r = size.minDimension / 2
    drawCircle(Color.White, radius = r - 2.dp.toPx(), center = c, style = Stroke(width = 4.dp.toPx()))
    drawCircle(accent, radius = r - 8.dp.toPx(), center = c, style = Stroke(width = 2.dp.toPx()))
    drawCircle(accent, radius = 3.dp.toPx(), center = c)
    val tick = 14.dp.toPx()
    for ((dx, dy) in listOf(0f to -1f, 0f to 1f, -1f to 0f, 1f to 0f)) {
      drawLine(
        accent,
        start = Offset(c.x + dx * (r - tick), c.y + dy * (r - tick)),
        end = Offset(c.x + dx * r, c.y + dy * r),
        strokeWidth = 2.dp.toPx(),
      )
    }
  }
}

/**
 * The Collect list: every layer that takes a feature, with a row per class for a layer drawn by unique values and one
 * row for any other, as in Field Maps. The filter matches class words and layer names, so typing narrows the rows and
 * drops a layer with nothing left. Tapping a row starts that layer; a class row also starts its form with the class's
 * value. Same on iOS and in the PWA.
 */
@Composable
private fun TemplatePicker(templates: List<CaptureTemplate>, onChoose: (CaptureTemplate) -> Unit, onDismiss: () -> Unit) {
  var filter by rememberSaveable { mutableStateOf("") }
  var snap by rememberSaveable { mutableStateOf(SheetSnap.Half) }
  val c = Contour.colors
  val groups = remember(templates, filter) {
    // Layers keep the order they came in; so do the classes in each.
    templates.filter { it.matches(filter) }.groupBy { it.id }.values.toList()
  }
  FieldSheet(
    snap = snap,
    onSnapChange = { snap = it },
    handleDescription = stringResource(R.string.capture_pick_handle),
    stateDescription = stringResource(if (snap == SheetSnap.Half) R.string.capture_pick_half else R.string.capture_pick_full),
    modifier = Modifier.testTag("capture.templates"),
    halfFraction = 0.75f,
    fullFraction = 0.92f,
  ) {
    Row(
      Modifier.fillMaxWidth().padding(start = Spacing.gutter, end = Spacing.s4),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Text(stringResource(R.string.capture_pick_title), style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
      TextButton(onClick = onDismiss, modifier = Modifier.testTag("capture.template.cancel")) {
        Text(stringResource(R.string.capture_cancel))
      }
    }
    OutlinedTextField(
      value = filter,
      onValueChange = { filter = it },
      singleLine = true,
      placeholder = { Text(stringResource(R.string.capture_pick_filter)) },
      modifier = Modifier.fillMaxWidth().padding(horizontal = Spacing.gutter, vertical = Spacing.s8).testTag("capture.template.filter"),
    )
    if (groups.isEmpty()) {
      Text(
        stringResource(R.string.capture_pick_none),
        style = MaterialTheme.typography.bodyMedium,
        color = c.muted,
        modifier = Modifier.padding(Spacing.gutter).testTag("capture.template.none"),
      )
    }
    Column(Modifier.weight(1f).verticalScroll(rememberScrollState())) {
      groups.forEach { rows ->
        Text(
          rows.first().label,
          style = MaterialTheme.typography.labelLarge,
          color = c.muted,
          modifier = Modifier.fillMaxWidth().padding(horizontal = Spacing.gutter, vertical = Spacing.s8),
        )
        rows.forEach { t ->
          Row(
            Modifier
              .fillMaxWidth()
              .heightIn(min = 56.dp)
              .clickable { onChoose(t) }
              .padding(horizontal = Spacing.gutter)
              .testTag(if (t.className == null) "capture.template.${t.layerKey}" else "capture.template.${t.layerKey}.${t.preset?.value ?: t.className}"),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(Spacing.s12),
          ) {
            Box(Modifier.width(20.dp), contentAlignment = Alignment.Center) { LegendMark(t.kind, t.color) }
            Text(t.rowLabel, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
          }
        }
      }
    }
  }
}

@Composable
private fun kindLabel(kind: GeometryKind): String = stringResource(
  when (kind) {
    GeometryKind.Point -> R.string.capture_kind_point
    GeometryKind.Line -> R.string.capture_kind_line
    GeometryKind.Polygon -> R.string.capture_kind_polygon
  },
)

@Composable
private fun PlacementPanel(
  ui: CaptureUiState,
  banner: GpsBanner,
  onReticle: () -> Unit,
  viewModel: CaptureViewModel,
  modifier: Modifier,
) {
  val template = ui.template ?: return
  val gpsReady = banner is GpsBanner.Accuracy
  val metres = (banner as? GpsBanner.Accuracy)?.metres?.let { formatMetres(it) }
  Surface(
    modifier = modifier.fillMaxWidth().padding(Spacing.s12).testTag("capture.panel"),
    shape = MaterialTheme.shapes.large,
    color = MaterialTheme.colorScheme.surface,
    tonalElevation = 3.dp,
    shadowElevation = 6.dp,
  ) {
    Column(Modifier.padding(Spacing.s12), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
      Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.SpaceBetween, modifier = Modifier.fillMaxWidth()) {
        Column(Modifier.weight(1f)) {
          Text(template.rowLabel, style = MaterialTheme.typography.titleMedium)
          Text(
            if (template.className != null) "${template.label} · ${kindLabel(template.kind)}" else kindLabel(template.kind),
            style = MaterialTheme.typography.bodySmall,
            color = Contour.colors.muted,
          )
        }
        if (template.kind != GeometryKind.Point) {
          val size = Measure.describe(template.kind, ui.vertices)
          Text(
            stringResource(R.string.capture_vertices, ui.vertices.size) + (size?.let { " · $it" } ?: ""),
            style = MaterialTheme.typography.labelLarge,
            modifier = Modifier.testTag("capture.vertex_count"),
          )
        }
        TextButton(onClick = viewModel::cancel, modifier = Modifier.testTag("capture.cancel")) {
          Text(stringResource(R.string.capture_cancel))
        }
      }

      ui.averaging?.let { a ->
        val text = if (a.accuracyM != null) {
          stringResource(R.string.capture_averaging, a.counted, a.target, formatMetres(a.accuracyM!!))
        } else {
          stringResource(R.string.capture_averaging_waiting, a.counted, a.target)
        }
        Text(text, style = MaterialTheme.typography.bodySmall, modifier = Modifier.testTag("capture.averaging"))
        if (a.counted == 0 && a.rejected > 0) {
          // Nothing counts: say why and how to carry on, rather than leave the person waiting.
          Text(
            stringResource(R.string.capture_averaging_none, formatMetres(viewModel.rejectLimitM)),
            style = MaterialTheme.typography.bodySmall,
            color = Contour.colors.warn,
            modifier = Modifier.testTag("capture.averaging_none"),
          )
        } else if (a.rejected > 0) {
          Text(
            stringResource(R.string.capture_averaging_skipped, a.rejected, formatMetres(viewModel.rejectLimitM)),
            style = MaterialTheme.typography.bodySmall,
            color = Contour.colors.warn,
            modifier = Modifier.testTag("capture.averaging_skipped"),
          )
        }
      }

      Problems(ui)

      Text(
        stringResource(R.string.capture_tap_hint),
        style = MaterialTheme.typography.bodySmall,
        color = Contour.colors.muted,
        modifier = Modifier.testTag("capture.tap_hint"),
      )

      if (template.kind == GeometryKind.Point) {
        PointCommits(ui, gpsReady, metres, onReticle, viewModel)
      } else {
        VertexCommits(ui, gpsReady, onReticle, viewModel)
      }
    }
  }
}

@Composable
private fun PointCommits(ui: CaptureUiState, gpsReady: Boolean, metres: String?, onReticle: () -> Unit, vm: CaptureViewModel) {
  Row(verticalAlignment = Alignment.CenterVertically) {
    Text(
      stringResource(R.string.capture_average, CaptureViewModel.AVERAGE_FIXES),
      style = MaterialTheme.typography.bodyMedium,
      modifier = Modifier.weight(1f),
    )
    Switch(
      checked = ui.averageEnabled,
      onCheckedChange = vm::setAverageEnabled,
      colors = fieldSwitchColors(),
      modifier = Modifier.testTag("capture.average"),
    )
  }
  Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8), modifier = Modifier.fillMaxWidth()) {
    if (ui.averaging != null) {
      Button(
        onClick = vm::acceptAverage,
        modifier = Modifier.weight(1f).heightIn(min = Spacing.commitButton).testTag("capture.accept_now"),
      ) { Text(stringResource(R.string.capture_accept_now)) }
    } else {
      Button(
        onClick = vm::placeAtFix,
        enabled = gpsReady && !ui.busy,
        modifier = Modifier.weight(1f).heightIn(min = Spacing.commitButton).testTag("capture.use_location"),
      ) {
        Column(horizontalAlignment = Alignment.CenterHorizontally) {
          Text(stringResource(R.string.capture_my_location))
          if (metres != null) Text("±$metres m", style = MaterialTheme.typography.labelSmall)
        }
      }
    }
    FilledTonalButton(
      onClick = onReticle,
      enabled = !ui.busy && ui.averaging == null,
      modifier = Modifier.weight(1f).heightIn(min = Spacing.commitButton).testTag("capture.crosshair"),
    ) { Text(stringResource(R.string.capture_crosshair)) }
  }
}

@Composable
private fun VertexCommits(ui: CaptureUiState, gpsReady: Boolean, onReticle: () -> Unit, vm: CaptureViewModel) {
  Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8), modifier = Modifier.fillMaxWidth()) {
    Button(
      onClick = onReticle,
      enabled = !ui.busy,
      modifier = Modifier.weight(1f).heightIn(min = Spacing.commitButton).testTag("capture.vertex_here"),
    ) { Text(stringResource(R.string.capture_vertex_here)) }
    FilledTonalButton(
      onClick = vm::placeAtFix,
      enabled = gpsReady && !ui.busy,
      modifier = Modifier.weight(1f).heightIn(min = Spacing.commitButton).testTag("capture.vertex_gps"),
    ) { Text(stringResource(R.string.capture_vertex_gps)) }
  }
  StreamControls(ui, gpsReady, vm)
  Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8), modifier = Modifier.fillMaxWidth()) {
    OutlinedButton(
      onClick = vm::undo,
      enabled = ui.vertices.isNotEmpty() && !ui.busy,
      modifier = Modifier.weight(1f).testTag("capture.undo"),
    ) { Text(stringResource(R.string.capture_undo)) }
    Button(
      onClick = { vm.finish() },
      enabled = ui.vertices.isNotEmpty() && !ui.busy,
      modifier = Modifier.weight(1f).testTag("capture.finish"),
    ) { Text(stringResource(R.string.capture_finish)) }
  }
}

@Composable
private fun Problems(ui: CaptureUiState) = ProblemLines(ui.problems, ui.notice)

@Composable
internal fun ProblemLines(problems: List<GeometryProblem>, notice: CaptureNotice?) {
  val lines = buildList {
    problems.forEach { p ->
      add(
        when (p.code) {
          "too-few-vertices" -> stringResource(R.string.capture_problem_too_few, p.need ?: 0, p.have ?: 0)
          "self-intersection" -> stringResource(R.string.capture_problem_self_intersection)
          "zero-area" -> stringResource(R.string.capture_problem_zero_area)
          "ring-not-closed" -> stringResource(R.string.capture_problem_not_closed)
          "engine-error" -> stringResource(R.string.capture_problem_engine)
          else -> stringResource(R.string.capture_problem_position)
        },
      )
    }
    when (notice) {
      CaptureNotice.NoFix -> add(stringResource(R.string.capture_notice_no_fix))
      CaptureNotice.NoCenter -> add(stringResource(R.string.capture_notice_no_center))
      null -> Unit
    }
  }
  lines.forEach {
    Text(
      it,
      style = MaterialTheme.typography.bodySmall,
      color = MaterialTheme.colorScheme.error,
      modifier = Modifier.testTag("capture.problem"),
    )
  }
}

/** One decimal under 10 m, whole metres above, with the locale's own separator. */
fun formatMetres(m: Double): String =
  if (m < 1.0) String.format(Locale.getDefault(), "%.2f", m)
  else if (m < 10.0) String.format(Locale.getDefault(), "%.1f", m) else String.format(Locale.getDefault(), "%.0f", m)

/** Stream, pause and resume, and undo of the last seconds, with a line saying what streaming is doing. */
@Composable
private fun StreamControls(ui: CaptureUiState, gpsReady: Boolean, vm: CaptureViewModel) {
  // The status line speaks the unit picked on the spacing chips, else the phone's region.
  val feetPref by vm.streamFeet.collectAsStateWithLifecycle()
  val system = when (feetPref) {
    true -> Measure.System.Imperial
    false -> Measure.System.Metric
    null -> Measure.systemFor(Locale.getDefault())
  }
  val streaming = ui.stream == StreamMode.Running
  // The phone must not sleep while it follows you; locking the screen stops the GPS watch.
  val view = androidx.compose.ui.platform.LocalView.current
  DisposableEffect(streaming) {
    view.keepScreenOn = streaming
    onDispose { view.keepScreenOn = false }
  }
  if (ui.stream != StreamMode.Off) {
    val state = stringResource(if (streaming) R.string.capture_stream_running else R.string.capture_stream_paused)
    val dist = ui.streamPolicy.distanceM
    val ms = ui.streamPolicy.intervalMs
    val timeText = ms?.let { formatSeconds(it) }
    val status = when {
      dist != null && timeText != null -> stringResource(R.string.capture_stream_status_both, state, Measure.formatLength(dist, system = system), timeText)
      timeText != null -> stringResource(R.string.capture_stream_status_time, state, timeText)
      else -> stringResource(R.string.capture_stream_status, state, Measure.formatLength(dist ?: StreamPolicy.DEFAULT_DISTANCE_M, system = system))
    }
    Text(
      status,
      style = MaterialTheme.typography.bodySmall,
      modifier = Modifier.testTag("capture.stream_status"),
    )
    if (streaming && !ui.streamKeptAlive) {
      Text(
        stringResource(R.string.capture_stream_no_background),
        style = MaterialTheme.typography.bodySmall,
        color = Contour.colors.warn,
        modifier = Modifier.testTag("capture.stream_no_background"),
      )
    }
    if (ui.streamSkipped > 0) {
      Text(
        pluralStringResource(R.plurals.capture_stream_skipped, ui.streamSkipped, ui.streamSkipped, formatMetres(ui.streamPolicy.maxAccuracyM ?: StreamPolicy.FALLBACK_MAX_ACCURACY_M)),
        style = MaterialTheme.typography.bodySmall,
        color = Contour.colors.warn,
        modifier = Modifier.testTag("capture.stream_skipped"),
      )
    }
  }
  StreamSpacing(ui.streamPolicy, vm)
  // The notification that keeps streaming going with the screen off needs its permission (Android 13 and up):
  // asked as streaming starts, and streaming starts whatever the answer.
  val context = LocalContext.current
  var afterAsk by remember { mutableStateOf<(() -> Unit)?>(null) }
  val notificationLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
    afterAsk?.invoke()
    afterAsk = null
  }
  fun begin(go: () -> Unit) {
    if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.TIRAMISU &&
      context.checkSelfPermission(android.Manifest.permission.POST_NOTIFICATIONS) != android.content.pm.PackageManager.PERMISSION_GRANTED
    ) {
      afterAsk = go
      notificationLauncher.launch(android.Manifest.permission.POST_NOTIFICATIONS)
    } else {
      go()
    }
  }
  Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8), modifier = Modifier.fillMaxWidth()) {
    when (ui.stream) {
      StreamMode.Off -> FilledTonalButton(
        onClick = { begin(vm::startStream) },
        enabled = gpsReady && !ui.busy,
        modifier = Modifier.weight(1f).testTag("capture.stream_start"),
      ) { Text(stringResource(R.string.capture_stream_start)) }
      StreamMode.Running -> FilledTonalButton(
        onClick = vm::pauseStream,
        modifier = Modifier.weight(1f).testTag("capture.stream_pause"),
      ) { Text(stringResource(R.string.capture_stream_pause)) }
      StreamMode.Paused -> FilledTonalButton(
        onClick = { begin(vm::resumeStream) },
        enabled = gpsReady && !ui.busy,
        modifier = Modifier.weight(1f).testTag("capture.stream_resume"),
      ) { Text(stringResource(R.string.capture_stream_resume)) }
    }
    if (ui.stream != StreamMode.Off) {
      OutlinedButton(
        onClick = { vm.undoRecent() },
        enabled = ui.vertexAt.lastOrNull() != null && !ui.busy,
        modifier = Modifier.weight(1f).testTag("capture.stream_undo"),
      ) { Text(stringResource(R.string.capture_stream_undo, (CaptureViewModel.UNDO_WINDOW_MS / 1000).toInt())) }
    }
  }
}

/** "5 s" or "1 min 30 s", whole seconds. */
internal fun formatSeconds(ms: Long): String {
  val s = (ms / 1000).coerceAtLeast(1)
  return if (s < 60) "$s s" else if (s % 60 == 0L) "${s / 60} min" else "${s / 60} min ${s % 60} s"
}

private val SPACING_PRESETS_M = listOf(1.0, 3.0, 5.0, 10.0, 25.0)
private val SPACING_PRESETS_FT = listOf(3.0, 10.0, 15.0, 30.0, 100.0)
private val INTERVAL_PRESETS_S = listOf(2L, 5L, 10L, 30L)
private const val FT_PER_M = 3.28084

/**
 * How often streaming drops a vertex: every so many metres or feet, every so many seconds, or both (whichever comes
 * first). Chips for the common values and a typed value for the rest. Changes apply to the next fix, even mid-stream.
 */
@Composable
private fun StreamSpacing(policy: StreamPolicy, vm: CaptureViewModel) {
  val onChange = vm::setStreamPolicy
  var open by rememberSaveable { mutableStateOf(false) }
  val feetPref by vm.streamFeet.collectAsStateWithLifecycle()
  val feet = feetPref ?: (Measure.systemFor(Locale.getDefault()) == Measure.System.Imperial)
  var custom by remember { mutableStateOf<String?>(null) } // "distance" or "time" while the typing dialog is up
  TextButton(onClick = { open = !open }, modifier = Modifier.testTag("capture.stream_spacing_toggle")) {
    Text(stringResource(if (open) R.string.capture_stream_spacing_hide else R.string.capture_stream_spacing_show))
  }
  if (!open) return
  val dist = policy.distanceM
  val secs = policy.intervalMs?.let { it / 1000 }
  val presets = if (feet) SPACING_PRESETS_FT else SPACING_PRESETS_M
  fun toM(v: Double) = if (feet) v / FT_PER_M else v
  fun fromM(m: Double) = if (feet) m * FT_PER_M else m
  fun unit() = if (feet) "ft" else "m"
  fun num(v: Double) = if (v == Math.floor(v)) v.toLong().toString() else String.format(Locale.getDefault(), "%.1f", v)
  val distIsPreset = dist != null && presets.any { kotlin.math.abs(toM(it) - dist) < 0.01 }
  val timeIsPreset = secs != null && secs in INTERVAL_PRESETS_S && policy.intervalMs!! % 1000 == 0L
  Column(verticalArrangement = Arrangement.spacedBy(Spacing.s4), modifier = Modifier.fillMaxWidth().testTag("capture.stream_spacing")) {
    Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8), verticalAlignment = Alignment.CenterVertically) {
      FilterChip(selected = !feet, onClick = { vm.setStreamFeet(false) }, label = { Text(stringResource(R.string.capture_stream_unit_m)) }, modifier = Modifier.testTag("capture.stream_unit_m"))
      FilterChip(selected = feet, onClick = { vm.setStreamFeet(true) }, label = { Text(stringResource(R.string.capture_stream_unit_ft)) }, modifier = Modifier.testTag("capture.stream_unit_ft"))
    }
    Text(stringResource(R.string.capture_stream_spacing_distance), style = MaterialTheme.typography.labelMedium)
    Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8), modifier = Modifier.horizontalScroll(rememberScrollState())) {
      FilterChip(
        selected = dist == null,
        // Distance off leaves time as the only rule, so it needs one.
        onClick = { onChange(policy.copy(distanceM = null, intervalMs = policy.intervalMs ?: 5_000L)) },
        label = { Text(stringResource(R.string.capture_stream_spacing_off)) },
      )
      presets.forEach { v ->
        FilterChip(
          selected = dist != null && kotlin.math.abs(toM(v) - dist) < 0.01,
          onClick = { onChange(policy.copy(distanceM = toM(v))) },
          label = { Text("${num(v)} ${unit()}") },
          modifier = Modifier.testTag("capture.stream_dist_${num(v)}"),
        )
      }
      FilterChip(
        selected = dist != null && !distIsPreset,
        onClick = { custom = "distance" },
        label = { Text(if (dist != null && !distIsPreset) "${num(fromM(dist))} ${unit()}" else stringResource(R.string.capture_stream_spacing_custom)) },
        modifier = Modifier.testTag("capture.stream_dist_custom"),
      )
    }
    Text(stringResource(R.string.capture_stream_spacing_time), style = MaterialTheme.typography.labelMedium)
    Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s8), modifier = Modifier.horizontalScroll(rememberScrollState())) {
      FilterChip(
        selected = secs == null,
        onClick = { onChange(policy.copy(intervalMs = null, distanceM = policy.distanceM ?: StreamPolicy.DEFAULT_DISTANCE_M)) },
        label = { Text(stringResource(R.string.capture_stream_spacing_off)) },
      )
      INTERVAL_PRESETS_S.forEach { v ->
        FilterChip(
          selected = secs == v && policy.intervalMs!! % 1000 == 0L,
          onClick = { onChange(policy.copy(intervalMs = v * 1000)) },
          label = { Text("$v s") },
          modifier = Modifier.testTag("capture.stream_time_$v"),
        )
      }
      FilterChip(
        selected = secs != null && !timeIsPreset,
        onClick = { custom = "time" },
        label = { Text(if (secs != null && !timeIsPreset) formatSeconds(policy.intervalMs!!) else stringResource(R.string.capture_stream_spacing_custom)) },
        modifier = Modifier.testTag("capture.stream_time_custom"),
      )
    }
  }
  custom?.let { which ->
    val isDist = which == "distance"
    var text by remember { mutableStateOf("") }
    AlertDialog(
      onDismissRequest = { custom = null },
      title = { Text(stringResource(if (isDist) R.string.capture_stream_custom_distance else R.string.capture_stream_custom_time)) },
      text = {
        OutlinedTextField(
          value = text,
          onValueChange = { text = it.filter { c -> c.isDigit() || c == '.' || c == ',' } },
          singleLine = true,
          suffix = { Text(if (isDist) unit() else "s") },
          keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Decimal),
          modifier = Modifier.testTag("capture.stream_custom_value"),
        )
      },
      confirmButton = {
        val v = text.replace(',', '.').toDoubleOrNull()
        TextButton(
          enabled = v != null && v > 0.0,
          onClick = {
            if (v != null) {
              // Distance floor 0.1 m, time floor 1 s: below that every fix is a vertex.
              if (isDist) onChange(policy.copy(distanceM = toM(v).coerceAtLeast(0.1)))
              else onChange(policy.copy(intervalMs = (v * 1000).toLong().coerceAtLeast(1000L)))
            }
            custom = null
          },
          modifier = Modifier.testTag("capture.stream_custom_ok"),
        ) { Text(stringResource(R.string.capture_stream_ok)) }
      },
      dismissButton = { TextButton(onClick = { custom = null }) { Text(stringResource(R.string.capture_cancel)) } },
    )
  }
}
