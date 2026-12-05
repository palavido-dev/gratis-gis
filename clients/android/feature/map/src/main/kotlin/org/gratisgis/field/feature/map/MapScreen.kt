// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import android.graphics.PointF
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.IconButton
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshots.SnapshotStateMap
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.clickable
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.RadioButton
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Switch
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import kotlinx.coroutines.launch
import androidx.compose.ui.text.style.TextOverflow
import org.gratisgis.field.core.design.Contour
import org.gratisgis.field.core.design.FieldHeader
import org.gratisgis.field.core.design.FieldTone
import org.gratisgis.field.core.design.MapControl
import org.gratisgis.field.core.design.StatusChip
import org.gratisgis.field.core.design.Handedness
import org.gratisgis.field.core.design.LocalHandedness
import org.gratisgis.field.core.design.ThumbStackBottom
import org.gratisgis.field.core.design.ThumbStackTop
import org.gratisgis.field.core.design.headerBottom
import org.gratisgis.field.core.design.FieldIcon
import org.gratisgis.field.core.design.FieldIcons
import org.gratisgis.field.core.design.R as Design
import org.gratisgis.field.core.design.Spacing
import org.maplibre.android.MapLibre
import org.maplibre.android.camera.CameraUpdateFactory
import org.maplibre.android.geometry.LatLng
import org.maplibre.android.geometry.LatLngBounds
import org.maplibre.android.maps.MapLibreMap
import org.maplibre.android.maps.MapView

/**
 * The Map tab (design 1d): the collection's layers over its basemap.
 *
 * @param repository where the collection's layers, packages and web map come from.
 * @param online whether the device has a network; with a prepared package under
 *   the view the package wins either way, see [chooseBasemap].
 * @param preferredCollectionId opened first when it is downloaded.
 * @param controller handle for the capture flow; see [MapController].
 * @param onIdentify a tap landed on a feature. M3 opens the details screen from it.
 * @param onLocate the locate button was pressed. M2 starts watching the fix.
 * @param onCollectionChanged the collection on screen changed (null when none),
 *   so the capture flow knows which layers can be added to.
 * @param onDownloadCollection the person asked, from the "not downloaded" notice, to download
 *   the collection on screen.
 * @param reloadKey changes when what is on the device changed under the map (a download finished),
 *   so the picker and the collection are read again.
 */
@Composable
fun MapScreen(
  repository: MapRepository,
  online: Boolean,
  modifier: Modifier = Modifier,
  preferredCollectionId: String? = null,
  controller: MapController = remember { MapController() },
  onIdentify: (IdentifiedFeature) -> Unit = {},
  onLocate: () -> Unit = {},
  onCollectionChanged: (String?) -> Unit = {},
  onDownloadCollection: (String) -> Unit = {},
  reloadKey: Int = 0,
  onBack: (() -> Unit)? = null,
  /** The header's chips after the Offline one (the queue and refused counts), supplied by the app. */
  headerActions: @Composable RowScope.(compact: Boolean) -> Unit = {},
  offlineInActions: Boolean = false,
  /** Height of a panel across the bottom (placing, moving): the thumb stack lifts above it. */
  bottomObstruction: Dp = 0.dp,
  /** Opens the app's More menu. The header shows its button only when this is set. */
  onMore: (() -> Unit)? = null,
  /** The + and - buttons. Shown only when an accessibility service is on, since everyone else pinches. */
  zoomButtons: Boolean = MapTestHooks.zoomButtons ?: rememberAssistiveTechOn(),
) {
  var collections by remember { mutableStateOf<List<MapCollection>?>(null) }
  var selectedId by rememberSaveable { mutableStateOf<String?>(null) }
  var content by remember { mutableStateOf<MapContent?>(null) }
  // The selected collection is one the portal draws, and it could not be loaded.
  var onlineLoadFailed by remember { mutableStateOf(false) }

  // The downloaded collections, and while online the others, drawn from the portal.
  LaunchedEffect(repository, online, reloadKey) { collections = repository.pickerCollections(online) }
  val list = collections
  LaunchedEffect(list, preferredCollectionId) {
    if (list != null && list.none { it.id == selectedId }) {
      selectedId = list.firstOrNull { it.id == preferredCollectionId }?.id
        ?: list.firstOrNull { it.downloaded }?.id
        ?: list.firstOrNull()?.id
    }
  }
  val onCollectionChangedNow by rememberUpdatedState(onCollectionChanged)
  LaunchedEffect(selectedId) { onCollectionChangedNow(selectedId) }
  // Reload when the collection changes and when the network comes or goes:
  // the web map's order and basemap are only fetched while online.
  LaunchedEffect(selectedId, online, list, reloadKey) {
    val id = selectedId
    val entry = list?.firstOrNull { it.id == id }
    onlineLoadFailed = false
    content = when {
      id == null -> null
      entry != null && !entry.downloaded -> repository.loadOnline(id).also { onlineLoadFailed = it == null }
      else -> repository.load(id)
    }
  }

  Box(modifier.fillMaxSize().testTag("screen.map")) {
    val loaded = content
    // The strip (and its arrow) is part of the loaded map; the other states get just the arrow.
    if (onBack != null && (list == null || loaded == null)) {
      IconButton(
        onClick = onBack,
        modifier = Modifier.align(Alignment.TopStart).statusBarsPadding().size(Spacing.touchTarget).testTag("map.back"),
      ) {
        FieldIcon(FieldIcons.arrowLeft, stringResource(Design.string.nav_back), tint = MaterialTheme.colorScheme.primary)
      }
    }
    when {
      list == null -> Text(stringResource(R.string.map_loading), Modifier.align(Alignment.Center))
      loaded == null && onlineLoadFailed -> Text(
        stringResource(R.string.map_online_only_failed),
        Modifier.align(Alignment.Center).padding(Spacing.s16).testTag("map.online_only_failed"),
      )
      loaded == null -> Text(
        stringResource(R.string.map_no_collection),
        Modifier.align(Alignment.Center).padding(Spacing.s16).testTag("map.empty"),
      )
      else -> MapContentView(
        content = loaded,
        collections = list,
        online = online,
        controller = controller,
        onSelectCollection = { selectedId = it },
        onIdentify = onIdentify,
        onLocate = onLocate,
        onDownloadCollection = onDownloadCollection,
        onBack = onBack,
        headerActions = headerActions,
        offlineInActions = offlineInActions,
        bottomObstruction = bottomObstruction,
        onMore = onMore,
        repository = repository,
        zoomButtons = zoomButtons,
      )
    }
  }
}

@Composable
private fun MapContentView(
  content: MapContent,
  collections: List<MapCollection>,
  online: Boolean,
  controller: MapController,
  onSelectCollection: (String) -> Unit,
  onIdentify: (IdentifiedFeature) -> Unit,
  onLocate: () -> Unit,
  onDownloadCollection: (String) -> Unit,
  onBack: (() -> Unit)?,
  headerActions: @Composable RowScope.(compact: Boolean) -> Unit,
  offlineInActions: Boolean,
  bottomObstruction: Dp,
  onMore: (() -> Unit)?,
  repository: MapRepository,
  zoomButtons: Boolean,
) {
  val context = LocalContext.current
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  val mapView = remember {
    MapLibre.getInstance(context.applicationContext)
    // Before the first MapView: the portal's vector tiles need the session's token.
    repository.useTileAuth()
    MapView(context)
  }
  var map by remember { mutableStateOf<MapLibreMap?>(null) }
  val visibility: SnapshotStateMap<String, Boolean> = remember(content.collectionId) {
    mutableStateMapOf<String, Boolean>().also { m -> content.layers.forEach { m[it.id] = it.visible } }
  }
  var center by remember(content.collectionId) {
    mutableStateOf(content.bounds?.takeIf { it.size == 4 }?.let { LatLon((it[1] + it[3]) / 2, (it[0] + it[2]) / 2) })
  }
  var bearing by remember { mutableStateOf(0.0) }
  // Where the camera was, kept with the screen's saved state: a screen pushed over the map (the camera)
  // takes the map out of composition, and it must come back to the same place, also after the process
  // was killed. Tied to the collection it was for, so another collection frames its own data.
  var savedCamera by rememberSaveable { mutableStateOf<List<Double>?>(null) }
  var savedCameraFor by rememberSaveable { mutableStateOf<String?>(null) }
  val collectionIdNow by rememberUpdatedState(content.collectionId)
  // False until the camera was put where it belongs, so the map's first, default position is not saved.
  val cameraReady = remember { booleanArrayOf(false) }
  val onIdentifyNow by rememberUpdatedState(onIdentify)
  val density = LocalDensity.current
  // Scale, logo and attribution sit in the corner opposite the thumb stack, so the thumb never covers them.
  val ornamentHand = LocalHandedness.current
  LaunchedEffect(map, ornamentHand) {
    val m = map ?: return@LaunchedEffect
    val gravity = android.view.Gravity.BOTTOM or (if (ornamentHand == Handedness.Right) android.view.Gravity.START else android.view.Gravity.END)
    val margin = with(density) { Spacing.s12.roundToPx() }
    m.uiSettings.logoGravity = gravity
    m.uiSettings.setLogoMargins(margin, margin, margin, margin)
    m.uiSettings.attributionGravity = gravity
    // The attribution sits beside the logo: MapLibre's own 92dp, plus the extra logo margin set above (its default is 4dp).
    val besideLogo = with(density) { (92.dp + (Spacing.s12 - 4.dp)).roundToPx() }
    if (ornamentHand == Handedness.Right) m.uiSettings.setAttributionMargins(besideLogo, margin, margin, margin)
    else m.uiSettings.setAttributionMargins(margin, margin, besideLogo, margin)
  }

  DisposableEffect(lifecycle, mapView) {
    val observer = LifecycleEventObserver { _, event ->
      when (event) {
        Lifecycle.Event.ON_CREATE -> mapView.onCreate(null)
        Lifecycle.Event.ON_START -> mapView.onStart()
        Lifecycle.Event.ON_RESUME -> mapView.onResume()
        Lifecycle.Event.ON_PAUSE -> mapView.onPause()
        Lifecycle.Event.ON_STOP -> mapView.onStop()
        Lifecycle.Event.ON_DESTROY -> mapView.onDestroy()
        else -> Unit
      }
    }
    lifecycle.addObserver(observer)
    onDispose {
      lifecycle.removeObserver(observer)
      // The screen leaving composition is not the activity dying; stop
      // the renderer and release it either way, a new MapView is cheap.
      mapView.onPause()
      mapView.onStop()
      mapView.onDestroy()
    }
  }

  DisposableEffect(mapView) {
    mapView.getMapAsync { m ->
      controller.map = m
      // Past this the basemap has nothing more to show and the map reads as blank.
      m.setMaxZoomPreference(MapController.MAX_ZOOM)
      controller.view = mapView
      m.uiSettings.isCompassEnabled = false
      m.uiSettings.isRotateGesturesEnabled = true
      m.addOnCameraIdleListener {
        val target = m.cameraPosition.target
        val latLon = target?.let { LatLon(it.latitude, it.longitude) }
        center = latLon
        controller.cameraMoved(latLon, m.cameraPosition.bearing, m.cameraPosition.zoom)
        bearing = m.cameraPosition.bearing
        if (cameraReady[0] && latLon != null) {
          savedCamera = listOf(latLon.lat, latLon.lon, m.cameraPosition.zoom, m.cameraPosition.bearing)
          savedCameraFor = collectionIdNow
        }
      }
      m.addOnCameraMoveListener { bearing = m.cameraPosition.bearing }
      m.addOnMapClickListener { latLng ->
        // Placing with the crosshair: a tap brings that spot under it. Pans and pinches never reach here.
        if (controller.tapToPlace) {
          controller.panTo(latLng)
          return@addOnMapClickListener true
        }
        val point: PointF = m.projection.toScreenLocation(latLng)
        val hit = controller.identifyAt(point, with(density) { 22.dp.toPx() })
        if (hit != null) {
          MapTestHooks.lastIdentified = hit
          onIdentifyNow(hit)
        }
        hit != null
      }
      map = m
    }
    MapTestHooks.controller = controller
    onDispose {
      if (MapTestHooks.controller === controller) MapTestHooks.controller = null
      controller.map = null
      controller.view = null
      controller.style = null
    }
  }

  controller.layers = content.layers
  controller.vectorTiles = content.vectorTiles
  controller.visible.clear()
  controller.visible.addAll(content.layers.filter { visibility[it.id] ?: it.visible }.map { it.id })

  // The basemap picked in the layers sheet, for this visit only (the web app does the same). Null follows the map's own.
  var pickedBasemapId by rememberSaveable(content.collectionId) { mutableStateOf<String?>(null) }
  // The library is read once the map is showing, so opening the map never waits on it. Until then, the cached list.
  var freshOptions by remember(content.collectionId) { mutableStateOf<List<BasemapOption>?>(null) }
  LaunchedEffect(content.mapId, online) {
    val id = content.mapId
    if (online && id != null) repository.refreshBasemapOptions(id)?.let { freshOptions = it }
  }
  val basemapOptions = freshOptions ?: content.basemapOptions
  val picked = basemapOptions.firstOrNull { it.id == pickedBasemapId && it.id != content.onlineBasemapId }
  val choice = remember(online, content, center, picked) {
    chooseBasemap(online, content.packages, center, content.onlineBasemap, picked?.basemap)
  }

  // Frame the data once per collection, before the first style so the
  // basemap choice above is made for the right place.
  LaunchedEffect(map, content.collectionId) {
    val m = map ?: return@LaunchedEffect
    cameraReady[0] = false
    val saved = savedCamera?.takeIf { it.size == 4 && savedCameraFor == content.collectionId }
    if (saved != null) {
      // Coming back to a map that was already framed (from the camera): the same place, not the whole collection.
      m.moveCamera(
        CameraUpdateFactory.newCameraPosition(
          org.maplibre.android.camera.CameraPosition.Builder()
            .target(LatLng(saved[0], saved[1])).zoom(saved[2]).bearing(saved[3]).build(),
        ),
      )
      cameraReady[0] = true
      return@LaunchedEffect
    }
    val b = content.bounds?.takeIf { it.size == 4 }
    if (b == null) {
      cameraReady[0] = true
      return@LaunchedEffect
    }
    val bounds = LatLngBounds.Builder()
      .include(LatLng(b[1], b[0]))
      .include(LatLng(b[3], b[2]))
      .build()
    val spanned = (b[2] - b[0]) > 1e-4 || (b[3] - b[1]) > 1e-4
    if (spanned) {
      val camera = m.getCameraForLatLngBounds(bounds, intArrayOf(96, 160, 96, 160))
      if (camera != null) {
        val zoom = camera.zoom.coerceAtMost(17.0)
        m.moveCamera(
          CameraUpdateFactory.newLatLngZoom(camera.target ?: LatLng((b[1] + b[3]) / 2, (b[0] + b[2]) / 2), zoom),
        )
      }
    } else {
      m.moveCamera(CameraUpdateFactory.newLatLngZoom(LatLng(b[1], b[0]), 14.0))
    }
    cameraReady[0] = true
  }

  LaunchedEffect(map, choice, content.collectionId, content.layers) {
    val m = map ?: return@LaunchedEffect
    controller.style = null
    val builder = MapStyleInstaller.build(
      choice = choice,
      content = content,
      visible = controller.visible.toSet(),
      sketchJson = controller.sketchJsonNow(),
      deviceJson = controller.deviceJsonNow(),
    )
    m.setStyle(builder) { style -> controller.style = style }
  }

  // Layer toggles flip the style layers in place; no style reload.
  LaunchedEffect(map, visibility.toMap()) {
    val style = controller.style ?: return@LaunchedEffect
    content.layers.forEach { spec ->
      val shown = visibility[spec.id] ?: spec.visible
      spec.styleLayerIds.forEach { id ->
        style.getLayer(id)?.setProperties(
          org.maplibre.android.style.layers.PropertyFactory.visibility(
            if (shown) org.maplibre.android.style.layers.Property.VISIBLE else org.maplibre.android.style.layers.Property.NONE,
          ),
        )
      }
    }
  }

  LaunchedEffect(content.collectionId, controller) {
    controller.refreshRequests.collect { (dataLayerId, layerKey) ->
      val spec = content.layers.firstOrNull { it.dataLayerId == dataLayerId && it.layerKey == layerKey }
        ?: return@collect
      val geoJson = repository.layerGeoJson(content.collectionId, spec)
      kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Main.immediate) {
        (controller.style?.getSource(spec.sourceId) as? org.maplibre.android.style.sources.GeoJsonSource)
          ?.setGeoJson(geoJson)
      }
    }
  }

  Box(Modifier.fillMaxSize()) {
    AndroidView(
      factory = { mapView },
      modifier = Modifier.fillMaxSize().testTag("map.view"),
    )

    MapHeader(
      title = content.title,
      online = online,
      collections = collections,
      onSelect = onSelectCollection,
      onBack = onBack,
      actions = headerActions,
      offlineInActions = offlineInActions,
      onMore = onMore,
      modifier = Modifier.align(Alignment.TopCenter),
    )

    // The notice can be put away for this visit; the map underneath is the same either way.
    var noticeDismissed by rememberSaveable(content.collectionId) { mutableStateOf(false) }
    if (content.onlineOnly && !noticeDismissed) {
      OnlineOnlyNotice(
        onDownload = { onDownloadCollection(content.collectionId) },
        onDismiss = { noticeDismissed = true },
        // Above the thumb stack (Add, Locate, Layers), which would otherwise cover its button.
        modifier = Modifier.align(Alignment.BottomCenter).padding(start = Spacing.s12, end = Spacing.s12, bottom = ThumbStackTop + Spacing.s8),
      )
    }

    var layersOpen by remember { mutableStateOf(false) }
    val controlsTop = headerBottom() + Spacing.s8
    val hand = LocalHandedness.current
    // The thumb stack: Layers and Locate sit just above the Add button, on the hand's side.
    Column(
      Modifier
        .align(hand.stackCorner)
        .padding(horizontal = Spacing.s16 + (Spacing.fab - Spacing.mapControl) / 2)
        // Above the Add button; above a placement or Move panel when one is up, as the web app keeps Locate above its sheet.
        .padding(bottom = maxOf(ThumbStackBottom + Spacing.fab + Spacing.s12, bottomObstruction + Spacing.s8)),
      verticalArrangement = Arrangement.spacedBy(Spacing.s8),
    ) {
      MapControl(
        FieldIcons.layers,
        stringResource(R.string.map_layers),
        onClick = { layersOpen = true },
        modifier = Modifier.testTag("map.layers"),
      )
      MapControl(FieldIcons.locateFixed, stringResource(R.string.map_locate), { onLocate() }, Modifier.testTag("map.locate"))
    }
    val zoomScope = rememberCoroutineScope()
    if (layersOpen) {
      LayersSheet(
        content.layers,
        visibility,
        // Only offered online: offline, the downloaded package is the basemap.
        basemaps = if (online) basemapOptions else emptyList(),
        currentBasemapId = picked?.id ?: content.onlineBasemapId,
        onPickBasemap = { pickedBasemapId = it },
        onZoomTo = { spec ->
          layersOpen = false
          zoomScope.launch {
            // The extent is read now, not when the map opened. A layer with none has nothing to zoom to.
            val box = content.layerBounds[spec.id] ?: repository.layerBounds(content.collectionId, spec)
            if (box != null) {
              visibility[spec.id] = true
              controller.fitBounds(box)
            }
          }
        },
        onDismiss = { layersOpen = false },
      )
    }

    // Zoom is by pinch; the + and - buttons are for people using TalkBack or another accessibility service.
    // The compass is used rarely, so it stays at the top right, out of the thumb's way.
    Column(
      Modifier.align(Alignment.TopEnd).padding(top = controlsTop, end = Spacing.s12),
      verticalArrangement = Arrangement.spacedBy(Spacing.s8),
    ) {
      if (zoomButtons) {
        MapControl(FieldIcons.plus, stringResource(R.string.map_zoom_in), { controller.zoomIn() }, Modifier.testTag("map.zoom_in"))
        MapControl(FieldIcons.minus, stringResource(R.string.map_zoom_out), { controller.zoomOut() }, Modifier.testTag("map.zoom_out"))
      }
      MapControl(
        FieldIcons.compass,
        stringResource(R.string.map_compass),
        { controller.resetNorth() },
        Modifier.rotate((-bearing).toFloat()).testTag("map.compass"),
      )
    }

    if (choice is BasemapChoice.NoBasemapHere) {
      // Leave the thumb stack's side clear, so the notice never sits over Locate.
      val clear = Spacing.s16 + Spacing.fab + Spacing.s12
      val atStart = hand == org.gratisgis.field.core.design.Handedness.Right
      Surface(
        Modifier.align(hand.ornamentCorner)
          .padding(start = if (atStart) Spacing.s12 else clear, end = if (atStart) clear else Spacing.s12, bottom = Spacing.s48 + Spacing.s12)
          .testTag("map.no_basemap"),
        shape = MaterialTheme.shapes.small,
        color = MaterialTheme.colorScheme.surface,
        tonalElevation = 2.dp,
      ) {
        Text(stringResource(R.string.map_no_basemap_here), Modifier.padding(Spacing.s12))
      }
    }
  }
}

/** The collection on screen is not on the device: it is drawn from the portal and needs a connection. */
@Composable
private fun OnlineOnlyNotice(onDownload: () -> Unit, onDismiss: () -> Unit, modifier: Modifier) {
  Surface(
    modifier.testTag("map.online_only"),
    shape = MaterialTheme.shapes.small,
    color = MaterialTheme.colorScheme.surface,
    tonalElevation = 3.dp,
    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant),
  ) {
    Row(
      Modifier.padding(horizontal = Spacing.s12, vertical = Spacing.s8),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
    ) {
      Text(stringResource(R.string.map_online_only_banner), Modifier.weight(1f), style = MaterialTheme.typography.bodySmall)
      TextButton(onClick = onDownload, modifier = Modifier.testTag("map.online_only.download")) {
        Text(stringResource(R.string.map_online_only_download))
      }
      IconButton(onClick = onDismiss, modifier = Modifier.size(Spacing.touchTarget).testTag("map.online_only.dismiss")) {
        FieldIcon(FieldIcons.close, stringResource(R.string.map_online_only_dismiss), tint = MaterialTheme.colorScheme.onSurfaceVariant)
      }
    }
  }
}

/** The header: back, the collection's name (a menu when there are several), the Offline chip, the app's chips, More. */
@Composable
fun MapHeader(
  title: String,
  online: Boolean,
  collections: List<MapCollection>,
  onSelect: (String) -> Unit,
  onBack: (() -> Unit)?,
  actions: @Composable RowScope.(compact: Boolean) -> Unit,
  offlineInActions: Boolean = false,
  onMore: (() -> Unit)?,
  modifier: Modifier,
) {
  var menu by remember { mutableStateOf(false) }
  // On a phone the chips shrink to an icon and a number, so back, a readable title and More always fit.
  BoxWithConstraints(modifier.fillMaxWidth()) {
  val compact = maxWidth < COMPACT_HEADER_WIDTH
  FieldHeader(
    title = title,
    onBack = onBack,
    backDescription = stringResource(Design.string.nav_back),
    backTestTag = "map.back",
    titleSlot = {
      Box {
        TextButton(
          onClick = { if (collections.size > 1) menu = true },
          modifier = Modifier.heightIn(min = Spacing.touchTarget).testTag("map.title"),
        ) {
          Text(title, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurface)
          if (collections.size > 1) {
            FieldIcon(FieldIcons.chevronDown, null, tint = MaterialTheme.colorScheme.onSurfaceVariant, size = 18.dp)
          }
        }
        DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
          collections.forEach { c ->
            DropdownMenuItem(
              text = {
                Text(if (c.downloaded) c.title else "${c.title} (${stringResource(R.string.map_online_only_tag)})")
              },
              onClick = { menu = false; onSelect(c.id) },
              modifier = Modifier.testTag("map.collection.${c.id}"),
            )
          }
        }
      }
    },
    actions = {
      Row(horizontalArrangement = Arrangement.spacedBy(if (compact) 4.dp else Spacing.s8), verticalAlignment = Alignment.CenterVertically) {
        if (!online && !offlineInActions) {
          val offline = stringResource(R.string.map_offline)
          StatusChip(
            label = if (compact) "" else offline,
            tone = FieldTone.Warn,
            icon = FieldIcons.wifiOff,
            modifier = Modifier.testTag("map.status.offline"),
            description = offline,
          )
        }
        actions(compact)
      }
      if (onMore != null) {
        IconButton(onClick = onMore, modifier = Modifier.size(Spacing.touchTarget).testTag("map.more")) {
          FieldIcon(FieldIcons.moreVertical, stringResource(R.string.map_more), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
      }
    },
  )
  }
}

/** Below this width the header's chips drop their words (every phone; a tablet keeps them). */
private val COMPACT_HEADER_WIDTH = 480.dp

/** The layer list as a sheet of full-width 56dp switch rows: easy to hit with a glove. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun LayersSheet(
  layers: List<MapLayerSpec>,
  visibility: SnapshotStateMap<String, Boolean>,
  basemaps: List<BasemapOption>,
  currentBasemapId: String?,
  onPickBasemap: (String) -> Unit,
  onZoomTo: (MapLayerSpec) -> Unit,
  onDismiss: () -> Unit,
) {
  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Contour.colors.surface1) {
    Column(Modifier.verticalScroll(rememberScrollState()).padding(bottom = Spacing.s16).testTag("map.layer_list")) {
      Text(
        stringResource(R.string.map_layers),
        style = MaterialTheme.typography.titleLarge,
        modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s8),
      )
      layers.forEach { spec ->
        val shown = visibility[spec.id] ?: spec.visible
        Row(Modifier.fillMaxWidth().heightIn(min = 56.dp), verticalAlignment = Alignment.CenterVertically) {
          // The name zooms to the layer's extent; the switch alone turns it on and off.
          val zoomLabel = stringResource(R.string.map_layer_zoom_to, spec.title)
          Box(
            Modifier
              .weight(1f)
              .heightIn(min = 56.dp)
              .clickable(onClickLabel = zoomLabel) { onZoomTo(spec) }
              .padding(start = Spacing.gutter)
              .testTag("map.layer_zoom.${spec.layerKey}"),
            contentAlignment = Alignment.CenterStart,
          ) {
            Text(spec.title, style = MaterialTheme.typography.bodyLarge)
          }
          Box(
            Modifier
              .size(width = 72.dp, height = 56.dp)
              .toggleable(value = shown, role = Role.Switch, onValueChange = { visibility[spec.id] = it })
              .semantics { contentDescription = spec.title }
              .testTag("map.layer.${spec.layerKey}"),
            contentAlignment = Alignment.Center,
          ) {
            Switch(checked = shown, onCheckedChange = null)
          }
        }
      }
      // One basemap is not a choice, so the picker shows from two.
      if (basemaps.size >= 2) {
        Text(
          stringResource(R.string.map_basemap),
          style = MaterialTheme.typography.titleLarge,
          modifier = Modifier.padding(start = Spacing.gutter, end = Spacing.gutter, top = Spacing.s16, bottom = Spacing.s8),
        )
        Column(Modifier.selectableGroup().testTag("map.basemap_list")) {
          basemaps.forEach { option ->
            Row(
              Modifier
                .fillMaxWidth()
                .heightIn(min = 56.dp)
                .selectable(selected = option.id == currentBasemapId, role = Role.RadioButton, onClick = { onPickBasemap(option.id) })
                .padding(horizontal = Spacing.gutter)
                .testTag("map.basemap.${option.id}"),
              verticalAlignment = Alignment.CenterVertically,
            ) {
              RadioButton(selected = option.id == currentBasemapId, onClick = null)
              Text(option.label, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.padding(start = Spacing.s16))
            }
          }
        }
      }
    }
  }
}

/** Lets the emulator tests reach the live [MapController]. Not for app code. */
object MapTestHooks {
  @Volatile
  var controller: MapController? = null

  @Volatile
  var lastIdentified: IdentifiedFeature? = null

  /** Forces the zoom buttons on or off; null follows the accessibility setting. */
  @Volatile
  var zoomButtons: Boolean? = null
}
