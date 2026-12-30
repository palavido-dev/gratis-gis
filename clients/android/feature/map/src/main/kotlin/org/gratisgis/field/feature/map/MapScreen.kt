// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.map

import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.background
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.runtime.produceState
import androidx.compose.material3.TabRow
import androidx.compose.material3.Tab
import androidx.compose.foundation.layout.height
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
import androidx.compose.material3.Button
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.text.style.TextAlign
import kotlinx.coroutines.delay
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.runtime.snapshots.SnapshotStateMap
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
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
import org.gratisgis.field.core.design.fieldSwitchColors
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

/** How long a map may open before the screen says it is still working (the same four seconds as iOS). */
private const val SLOW_OPEN_MS = 4_000L

/**
 * The Map tab (design 1d): the collection's layers over its basemap.
 *
 * @param repository where the collection's layers, packages and web map come from.
 * @param online whether the device has a network; with a prepared package under
 *   the view the package wins either way, see [chooseBasemap].
 * @param preferredCollectionId opened first when it is downloaded.
 * @param requestedCollectionId switch to this collection once it is in the list.
 * @param controller handle for the capture flow; see [MapController].
 * @param onIdentify a tap landed on a feature. M3 opens the details screen from it.
 * @param onLocate the locate button was pressed. M2 starts watching the fix.
 * @param onCollectionChanged the collection on screen changed (null when none),
 *   so the capture flow knows which layers can be added to.
 * @param onOpenCollection the person asked to open a collection's page, from the
 *   "not downloaded" notice, to download it.
 */
@Composable
fun MapScreen(
  repository: MapRepository,
  online: Boolean,
  modifier: Modifier = Modifier,
  preferredCollectionId: String? = null,
  /** Switch to this collection (once it is in the list), as when a saved shape belongs to another one. */
  requestedCollectionId: String? = null,
  controller: MapController = remember { MapController() },
  onIdentify: (IdentifiedFeature) -> Unit = {},
  /** Names a feature the way the records-in-view list does (title and first answers); the app supplies it. */
  describeHit: (IdentifiedFeature) -> IdentifiedFeature = { it },
  /** Navigate to a feature picked from the tap list (the app opens it in Navigate mode). */
  onNavigateHit: (IdentifiedFeature) -> Unit = {},
  onLocate: () -> Unit = {},
  onCollectionChanged: (String?) -> Unit = {},
  onOpenCollection: (String) -> Unit = {},
  onBack: (() -> Unit)? = null,
  /** The header's chips after the Offline one (the queue and refused counts), supplied by the app. */
  headerActions: @Composable RowScope.(compact: Boolean) -> Unit = {},
  offlineInActions: Boolean = false,
  /** Changes when a download of the shown collection starts or finishes, so the picker list (and the Live or Offline copy chip) is read again. */
  downloadSignal: Long = 0,
  /** True while a shape is being placed or moved: the title is then plain text, as on iOS, so the collection cannot change under it. */
  collectionSwitchLocked: Boolean = false,
  /** Height of a panel across the bottom (placing, moving): the thumb stack lifts above it. */
  bottomObstruction: Dp = 0.dp,
  /** Opens the app's More menu. The header shows its button only when this is set. */
  onMore: (() -> Unit)? = null,
  /** Under the Basemaps tab: save the area on screen (records and basemaps), and open the saved areas. */
  onDownloadArea: (() -> Unit)? = null,
  onOfflineAreas: (() -> Unit)? = null,
  /** The + and - buttons. Shown only when an accessibility service is on, since everyone else pinches. */
  zoomButtons: Boolean = MapTestHooks.zoomButtons ?: rememberAssistiveTechOn(),
  /** True while a card is open under the header (Navigate), which the top-right zoom buttons would run into. */
  hideZoomButtons: Boolean = false,
  /** Opens the list of records in view. The thumb stack shows its button only when this is set. */
  onList: (() -> Unit)? = null,
  /** True while that list is open, so its button reads as on. */
  listOpen: Boolean = false,
  /** False for the form's Location picker, so a spot picked in a form is not where the map opens next time. */
  rememberCamera: Boolean = true,
  /** Turns the utility network trace on and off. The thumb stack shows its button only when this is set. */
  onTrace: (() -> Unit)? = null,
  /** True while the trace is on, so its button reads as on. */
  traceOn: Boolean = false,
  /** How far a panel at the bottom (the trace) lifts the Add button, so the two never overlap. */
  addLift: Dp = 0.dp,
) {
  var collections by remember { mutableStateOf<List<MapCollection>?>(null) }
  var selectedId by rememberSaveable { mutableStateOf<String?>(null) }
  var content by remember { mutableStateOf<MapContent?>(null) }
  // The selected collection is one the portal draws, and it could not be loaded.
  var onlineLoadFailed by remember { mutableStateOf(false) }
  // The portal refused the read (not shared with this account), as opposed to not answering.
  var onlineLoadRefused by remember { mutableStateOf(false) }
  var opening by remember { mutableStateOf(false) }
  var slowOpen by remember { mutableStateOf(false) }
  // A collection that is not on the phone is live. A downloaded one opens on its copy (it shows unsent edits and
  // opens at once); the pill at the top flips it to live and back.
  var viewLive by rememberSaveable(selectedId) { mutableStateOf(false) }
  // The connection was lost on this visit and the map moved to the copy on the phone. When it returns the map
  // stays on the copy (never jumps mid-edit) and the pill offers to go back live.
  var lostConnection by rememberSaveable(selectedId) { mutableStateOf(false) }
  // Only a true to false change is a loss; a visit that starts offline is not one.
  var wasOnline by remember(selectedId) { mutableStateOf(online) }
  LaunchedEffect(online, selectedId) {
    if (!online) {
      viewLive = false
      if (wasOnline) lostConnection = true
    }
    wasOnline = online
  }

  // The downloaded collections, and while online the others, drawn from the portal.
  LaunchedEffect(repository, online, downloadSignal) { collections = repository.pickerCollections(online) }
  val list = collections
  LaunchedEffect(list, preferredCollectionId) {
    if (list != null && list.none { it.id == selectedId }) {
      selectedId = list.firstOrNull { it.id == preferredCollectionId }?.id
        ?: list.firstOrNull { it.downloaded }?.id
        ?: list.firstOrNull()?.id
    }
  }
  LaunchedEffect(list, requestedCollectionId) {
    if (requestedCollectionId != null && list?.any { it.id == requestedCollectionId } == true) selectedId = requestedCollectionId
  }
  val onCollectionChangedNow by rememberUpdatedState(onCollectionChanged)
  LaunchedEffect(selectedId) { onCollectionChangedNow(selectedId) }
  // Reload when the collection changes and when the network comes or goes:
  // the web map's order and basemap are only fetched while online.
  LaunchedEffect(selectedId, online, list, viewLive) {
    val id = selectedId
    val entry = list?.firstOrNull { it.id == id }
    onlineLoadFailed = false
    onlineLoadRefused = false
    opening = true
    try {
      content = when {
        id == null -> null
        entry != null && (!entry.downloaded || (viewLive && online)) -> {
          val live = repository.loadOnline(id)
          if (live == null && entry.downloaded) {
            // The portal did not answer: stay on the copy on this phone.
            viewLive = false
            repository.load(id)
          } else {
            onlineLoadFailed = live == null
            onlineLoadRefused = live == null && repository.liveOpenRefused
            live
          }
        }
        else -> repository.load(id)
      }
    } finally {
      opening = false
    }
  }
  // A map that takes a while says so (a download of the same collection can hold the read it waits on).
  LaunchedEffect(opening) {
    slowOpen = false
    if (opening) {
      delay(SLOW_OPEN_MS)
      slowOpen = true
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
      loaded == null && opening -> Column(
        Modifier.align(Alignment.Center).padding(Spacing.s16),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(Spacing.s12),
      ) {
        Text(stringResource(R.string.map_loading))
        if (slowOpen) {
          Text(
            stringResource(R.string.map_loading_slow),
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
            modifier = Modifier.testTag("map.loading.slow"),
          )
        }
      }
      loaded == null && onlineLoadFailed -> Text(
        stringResource(if (onlineLoadRefused) R.string.map_online_only_refused else R.string.map_online_only_failed),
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
        describeHit = describeHit,
        onNavigateHit = onNavigateHit,
        onLocate = onLocate,
        onOpenCollection = onOpenCollection,
        viewingLive = viewLive,
        lostConnection = lostConnection,
        onViewLive = { viewLive = it; if (it) lostConnection = false },
        onBack = onBack,
        headerActions = headerActions,
        offlineInActions = offlineInActions,
        collectionSwitchLocked = collectionSwitchLocked,
        bottomObstruction = bottomObstruction,
        onMore = onMore,
        onDownloadArea = onDownloadArea,
        onOfflineAreas = onOfflineAreas,
        repository = repository,
        zoomButtons = zoomButtons && !hideZoomButtons,
        onList = onList,
        listOpen = listOpen,
        rememberCamera = rememberCamera,
        onTrace = onTrace,
        traceOn = traceOn,
        addLift = addLift,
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
  describeHit: (IdentifiedFeature) -> IdentifiedFeature,
  onNavigateHit: (IdentifiedFeature) -> Unit,
  onLocate: () -> Unit,
  onOpenCollection: (String) -> Unit,
  viewingLive: Boolean,
  lostConnection: Boolean,
  onViewLive: (Boolean) -> Unit,
  onBack: (() -> Unit)?,
  headerActions: @Composable RowScope.(compact: Boolean) -> Unit,
  offlineInActions: Boolean,
  collectionSwitchLocked: Boolean,
  bottomObstruction: Dp,
  onMore: (() -> Unit)?,
  onDownloadArea: (() -> Unit)?,
  onOfflineAreas: (() -> Unit)?,
  repository: MapRepository,
  zoomButtons: Boolean,
  onList: (() -> Unit)?,
  listOpen: Boolean,
  rememberCamera: Boolean,
  onTrace: (() -> Unit)?,
  traceOn: Boolean,
  addLift: Dp,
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
  val layerStore = remember { PrefsLayerVisibilityStore(context) }
  val visibility: SnapshotStateMap<String, Boolean> = remember(content.collectionId) {
    val defaults = content.layers.associate { it.id to it.visible }
    mutableStateMapOf<String, Boolean>().also { m ->
      m.putAll(initialVisibility(defaults, layerStore.overrides(content.collectionId)))
    }
  }
  // Remember the user's on/off choices per collection, so leaving the map (the outbox, the camera) or a restart keeps them.
  LaunchedEffect(content.collectionId) {
    val defaults = content.layers.associate { it.id to it.visible }
    snapshotFlow { visibility.toMap() }.collect { layerStore.save(content.collectionId, visibilityOverrides(defaults, it)) }
  }
  var center by remember(content.collectionId) {
    mutableStateOf(content.bounds?.takeIf { it.size == 4 }?.let { LatLon((it[1] + it[3]) / 2, (it[0] + it[2]) / 2) })
  }
  var bearing by remember { mutableStateOf(0.0) }
  // Where the camera was, kept with the screen's saved state: a screen pushed over the map (the camera)
  // takes the map out of composition, and it must come back to the same place, also after the process
  // was killed. Tied to the collection it was for, so another collection frames its own data.
  // Kept per collection on the device, so a restart opens each map where it was left.
  val cameraMemory = remember { PrefsCameraMemory(context) }
  val collectionIdNow by rememberUpdatedState(content.collectionId)
  val rememberCameraNow by rememberUpdatedState(rememberCamera)
  // False until the camera was put where it belongs, so the map's first, default position is not saved.
  val cameraReady = remember { booleanArrayOf(false) }
  val onIdentifyNow by rememberUpdatedState(onIdentify)
  val describeNow by rememberUpdatedState(describeHit)
  val navigateNow by rememberUpdatedState(onNavigateHit)
  var underTap by remember { mutableStateOf<List<IdentifiedFeature>>(emptyList()) }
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
        if (rememberCameraNow && cameraReady[0] && latLon != null) {
          cameraMemory.save(
            collectionIdNow,
            SavedView(latLon.lat, latLon.lon, m.cameraPosition.zoom, m.cameraPosition.bearing),
          )
        }
      }
      m.addOnCameraMoveListener { bearing = m.cameraPosition.bearing }
      m.addOnMapClickListener { latLng ->
        // Placing with the crosshair: a tap brings that spot under it. Pans and pinches never reach here.
        if (controller.tapToPlace) {
          controller.panTo(latLng)
          return@addOnMapClickListener true
        }
        // A utility network trace is on: the tap picks the spot to trace, not a feature to open.
        controller.onTraceTap?.let { trace ->
          val perPx = m.projection.getMetersPerPixelAtLatitude(latLng.latitude)
          trace(latLng.latitude, latLng.longitude, (perPx * with(density) { 40.dp.toPx() }).coerceIn(15.0, 250.0))
          return@addOnMapClickListener true
        }
        val point: PointF = m.projection.toScreenLocation(latLng)
        val hits = controller.identifyAllAt(point, with(density) { 22.dp.toPx() })
        when {
          hits.size == 1 -> {
            MapTestHooks.lastIdentified = hits[0]
            onIdentifyNow(hits[0])
          }
          // Several features under one tap (a point inside a polygon): the person picks which.
          hits.size > 1 -> {
            MapTestHooks.lastIdentified = hits[0]
            underTap = hits.map { describeNow(it) }
          }
        }
        hits.isNotEmpty()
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
  controller.publishVisible()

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
  // Offline, only what was saved for this place can draw. Imagery the person picked comes from its package.
  val savedHere = remember(content.packages, center) { offlineBasemapsAt(content.packages, center) }
  val offlineAvailable = remember(savedHere, content.onlineBasemapId) {
    savedHere.mapNotNull { it.basemapId }.toSet() +
      (if (savedHere.any { !it.isRaster }) setOfNotNull(content.onlineBasemapId) else emptySet())
  }
  val offlineImageryPick = pickedBasemapId?.takeIf { id -> savedHere.any { it.basemapId == id } }
  val choice = remember(online, content, center, picked, offlineImageryPick) {
    chooseBasemap(online, content.packages, center, content.onlineBasemap, picked?.basemap, offlineImageryPick)
  }
  val shownBasemapId = if (!online && choice is BasemapChoice.Offline) {
    choice.pkg.basemapId ?: content.onlineBasemapId
  } else {
    picked?.id ?: content.onlineBasemapId
  }

  // Frame the data once per collection, before the first style so the
  // basemap choice above is made for the right place.
  LaunchedEffect(map, content.collectionId) {
    val m = map ?: return@LaunchedEffect
    cameraReady[0] = false
    controller.setFramedFor(null)
    val saved = cameraMemory.saved(content.collectionId)
    if (saved != null) {
      // Coming back to a map that was framed before (from the camera, or an earlier session): the same place, not the whole collection.
      m.moveCamera(
        CameraUpdateFactory.newCameraPosition(
          org.maplibre.android.camera.CameraPosition.Builder()
            .target(LatLng(saved.lat, saved.lon)).zoom(saved.zoom).bearing(saved.bearing).build(),
        ),
      )
      cameraReady[0] = true
      controller.setFramedFor(content.collectionId)
      return@LaunchedEffect
    }
    val b = content.bounds?.takeIf { it.size == 4 }
    if (b == null) {
      cameraReady[0] = true
      controller.setFramedFor(content.collectionId)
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
    controller.setFramedFor(content.collectionId)
  }

  // Leaving the map: nothing is framed any more, so a later map does not trust this one's state.
  DisposableEffect(controller) { onDispose { controller.setFramedFor(null) } }

  LaunchedEffect(map, choice, content.collectionId, content.layers) {
    val m = map ?: return@LaunchedEffect
    // MapLibre may only be touched on the main thread. The effect already runs there in the app; this keeps it so under
    // a test clock that resumes a coroutine on another thread.
    kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Main.immediate) {
      controller.style = null
      val builder = MapStyleInstaller.build(
        choice = choice,
        content = content,
        visible = controller.visible.toSet(),
        sketchJson = controller.sketchJsonNow(),
        deviceJson = controller.deviceJsonNow(),
        traceJson = controller.traceJsonNow(),
        glyphsUrl = content.glyphsUrl,
      )
      m.setStyle(builder) { style ->
        controller.style = style
        // A refresh that arrived while the old style was on its way out was skipped; read every layer again from
        // current data so a basemap switch or reload never leaves stale points.
        content.layers.forEach { controller.refreshLayer(it.dataLayerId, it.layerKey) }
      }
    }
  }

  // Layer toggles flip the style layers in place; no style reload.
  LaunchedEffect(map, visibility.toMap()) {
    val style = controller.style ?: return@LaunchedEffect
    // A style a newer one has replaced throws IllegalStateException; the new style is built from current visibility.
    try {
      content.layers.forEach { spec ->
        val shown = visibility[spec.id] ?: spec.visible
        spec.visibilityLayerIds.forEach { id ->
          style.getLayer(id)?.setProperties(
            org.maplibre.android.style.layers.PropertyFactory.visibility(
              if (shown) org.maplibre.android.style.layers.Property.VISIBLE else org.maplibre.android.style.layers.Property.NONE,
            ),
          )
        }
      }
    } catch (_: IllegalStateException) {
    }
  }

  val openedAt = remember(content) { java.time.Instant.now() }
  LaunchedEffect(content.collectionId, controller) {
    controller.refreshRequests.collect { (dataLayerId, layerKey) ->
      val spec = content.layers.firstOrNull { it.dataLayerId == dataLayerId && it.layerKey == layerKey }
        ?: return@collect
      val tiled = content.vectorTiles[spec.id] != null
      val geoJson = if (tiled) repository.liveOverlayGeoJson(content.collectionId, spec, openedAt) else repository.layerGeoJson(content.collectionId, spec)
      kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.Main.immediate) {
        // A tiled layer's own source is the portal's tiles; what this phone sent goes in the overlay over them.
        val sourceId = if (tiled) spec.overlaySourceId else spec.sourceId
        // MapLibre refuses a style that a newer one has replaced (a basemap switch, a reload) with an
        // IllegalStateException. That style is on its way out and the new one is built from current data, so skip it.
        try {
          (controller.style?.getSource(sourceId) as? org.maplibre.android.style.sources.GeoJsonSource)
            ?.setGeoJson(geoJson)
        } catch (_: IllegalStateException) {
        }
      }
    }
  }

  // A send moves a feature from the queued overlay to the cached copy while this map is open (the phone came
  // back online, or the outbox was sent); read the layers again so the new point stays on the map.
  LaunchedEffect(content.collectionId, controller) {
    // The first emission refreshes too: the queue may have changed between the load and this collector starting.
    repository.queueChanges(content.collectionId).collect {
      content.layers.forEach { controller.refreshLayer(it.dataLayerId, it.layerKey) }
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
      switchLocked = collectionSwitchLocked,
      onMore = onMore,
      modifier = Modifier.align(Alignment.TopCenter),
    )

    // Live or offline copy, under the location pill. Tapping a live collection that is not on this phone
    // opens its page, where the download (and its progress) lives; a downloaded one flips between the two views.
    val downloadedHere = collections.firstOrNull { it.id == content.collectionId }?.downloaded == true
    // Offline with a copy on the phone: the map moved to the copy by itself, and the pill says so.
    val onCopyOffline = !online && downloadedHere && !content.onlineOnly
    if (content.onlineOnly || (downloadedHere && (online || onCopyOffline))) {
      val live = content.onlineOnly
      val backOnline = online && !live && lostConnection
      val label = stringResource(
        when {
          live -> R.string.map_pill_live
          backOnline -> R.string.map_pill_back_online
          else -> R.string.map_pill_copy
        },
      )
      val hint = stringResource(
        when {
          onCopyOffline -> R.string.map_pill_copy_lost
          backOnline -> R.string.map_pill_back_online_hint
          live && downloadedHere -> R.string.map_pill_live_to_copy
          live -> R.string.map_pill_live_to_download
          else -> R.string.map_pill_copy_to_live
        },
      )
      StatusChip(
        label = label,
        tone = when {
          live || backOnline -> FieldTone.Info
          onCopyOffline -> FieldTone.Warn
          else -> FieldTone.Success
        },
        icon = if (live) FieldIcons.cloudDownload else FieldIcons.cloudOff,
        modifier = Modifier
          .align(Alignment.TopCenter)
          // One row under the location pill (its 48dp tap box), clear of the zoom column.
          .padding(top = headerBottom() + Spacing.s8 + 48.dp)
          .testTag(if (live) "map.online_only" else "map.copy_pill"),
        // Nothing to switch to while offline.
        onClick = if (onCopyOffline) null else ({
          when {
            live && downloadedHere -> onViewLive(false)
            live -> onOpenCollection(content.collectionId)
            else -> onViewLive(true)
          }
        }),
        description = "$label. $hint",
      )
    }

    var layersOpen by remember { mutableStateOf(false) }
    val controlsTop = headerBottom() + Spacing.s8
    val hand = LocalHandedness.current
    // The thumb stack: the compass, Layers and Locate sit just above the Add button, on the hand's side.
    // The compass lives here, not at the top, so it never crowds a card (Navigate) that opens under the header.
    Column(
      Modifier
        .align(hand.stackCorner)
        .padding(horizontal = Spacing.s16 + (Spacing.fab - Spacing.mapControl) / 2)
        // Above the Add button; above a placement or Move panel when one is up, as the web app keeps Locate above its sheet.
        .padding(bottom = maxOf(ThumbStackBottom + addLift + Spacing.fab + Spacing.s12, bottomObstruction + Spacing.s8)),
      verticalArrangement = Arrangement.spacedBy(Spacing.s8),
    ) {
      if (onTrace != null) {
        MapControl(
          FieldIcons.route,
          stringResource(R.string.map_trace),
          onClick = onTrace,
          modifier = Modifier.testTag("map.trace"),
          active = traceOn,
        )
      }
      MapControl(
        FieldIcons.compass,
        stringResource(R.string.map_compass),
        { controller.resetNorth() },
        Modifier.rotate((-bearing).toFloat()).testTag("map.compass"),
      )
      if (onList != null) {
        MapControl(
          FieldIcons.table,
          stringResource(R.string.map_list),
          onClick = onList,
          modifier = Modifier.testTag("map.list"),
          active = listOpen,
        )
      }
      MapControl(
        FieldIcons.layers,
        stringResource(R.string.map_layers),
        onClick = { layersOpen = true },
        modifier = Modifier.testTag("map.layers"),
      )
      MapControl(FieldIcons.locateFixed, stringResource(R.string.map_locate), { onLocate() }, Modifier.testTag("map.locate"))
    }
    val zoomScope = rememberCoroutineScope()
    if (underTap.isNotEmpty()) {
      UnderTapSheet(
        underTap,
        controller = controller,
        onDetails = { hit -> underTap = emptyList(); onIdentifyNow(hit) },
        onNavigate = { hit -> underTap = emptyList(); navigateNow(hit) },
        onDismiss = { underTap = emptyList() },
      )
    }
    if (layersOpen) {
      LayersSheet(
        content.layers,
        visibility,
        basemaps = basemapOptions,
        // Null online: every basemap loads. Offline, only the ones saved for this place do.
        availableOffline = if (online) null else offlineAvailable,
        currentBasemapId = shownBasemapId,
        onPickBasemap = { pickedBasemapId = it },
        previews = repository.basemapPreviews,
        previewCenter = controller.cameraCenter.value,
        onDownloadArea = onDownloadArea?.let { go -> { layersOpen = false; go() } },
        onOfflineAreas = onOfflineAreas?.let { go -> { layersOpen = false; go() } },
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
    if (zoomButtons) {
      Column(
        Modifier.align(Alignment.TopEnd).padding(top = controlsTop, end = Spacing.s12),
        verticalArrangement = Arrangement.spacedBy(Spacing.s8),
      ) {
        MapControl(FieldIcons.plus, stringResource(R.string.map_zoom_in), { controller.zoomIn() }, Modifier.testTag("map.zoom_in"))
        MapControl(FieldIcons.minus, stringResource(R.string.map_zoom_out), { controller.zoomOut() }, Modifier.testTag("map.zoom_out"))
      }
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
        Text(
          // Online, "go online" is no advice: the map's basemap did not come, or is one this app cannot draw.
          stringResource(if (online) R.string.map_no_basemap_online else R.string.map_no_basemap_here),
          Modifier.padding(Spacing.s12),
        )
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
  switchLocked: Boolean = false,
  onMore: (() -> Unit)?,
  modifier: Modifier,
) {
  var menu by remember { mutableStateOf(false) }
  val canSwitch = collections.size > 1 && !switchLocked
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
          onClick = { if (canSwitch) menu = true },
          modifier = Modifier.heightIn(min = Spacing.touchTarget).testTag("map.title"),
        ) {
          Text(title, style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis, color = MaterialTheme.colorScheme.onSurface)
          if (canSwitch) {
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

/**
 * Several features under one tap: one row each, like the records-in-view list. A tap picks a row and shows Zoom,
 * Details and Navigate under it; after a Zoom, Back returns to the view the person had.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun UnderTapSheet(
  hits: List<IdentifiedFeature>,
  controller: MapController,
  onDetails: (IdentifiedFeature) -> Unit,
  onNavigate: (IdentifiedFeature) -> Unit,
  onDismiss: () -> Unit,
) {
  // Keyed on the hit, not its place, and reset when a new tap brings a new list.
  var picked by remember(hits) { mutableStateOf<String?>(null) }
  var before by remember { mutableStateOf<Triple<LatLon, Double, Double>?>(null) }
  // The sheet opens at about half the screen: frame the feature in the part left uncovered.
  val sheetInsetPx = with(LocalDensity.current) { (androidx.compose.ui.platform.LocalConfiguration.current.screenHeightDp.dp / 2).roundToPx() }
  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Contour.colors.surface1) {
    Column(Modifier.padding(bottom = Spacing.s16).testTag("map.under_tap")) {
      Text(
        stringResource(R.string.map_under_tap),
        style = MaterialTheme.typography.titleLarge,
        modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s8),
      )
      before?.let { (center, zoom, bearing) ->
        TextButton(
          onClick = { controller.restoreCamera(center, zoom, bearing); before = null },
          modifier = Modifier.padding(horizontal = Spacing.s8).heightIn(min = Spacing.touchTarget).testTag("map.under_tap.back"),
        ) {
          FieldIcon(FieldIcons.arrowLeft, null, tint = MaterialTheme.colorScheme.primary)
          Text(stringResource(R.string.map_hit_back), maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
      }
      Column(Modifier.verticalScroll(rememberScrollState())) {
        hits.forEachIndexed { i, hit ->
          val key = "${hit.dataLayerId}/${hit.layerKey}/${hit.globalId}"
          val isPicked = picked == key
          Row(
            Modifier.fillMaxWidth().heightIn(min = 64.dp)
              .background(if (isPicked) Contour.colors.surface2 else androidx.compose.ui.graphics.Color.Transparent)
              .clickable { picked = if (isPicked) null else key }
              .padding(horizontal = Spacing.gutter, vertical = Spacing.s8).testTag("map.under_tap.$i"),
            verticalAlignment = Alignment.CenterVertically,
          ) {
            SymbolSwatch(hit.symbol)
            Column(Modifier.padding(start = Spacing.s12)) {
              Text(hit.label ?: hit.layerTitle.orEmpty(), style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
              if (hit.extras.isNotEmpty()) {
                Text(hit.extras.joinToString("  ·  "), style = MaterialTheme.typography.bodyMedium, color = Contour.colors.muted, maxLines = 2)
              }
              if (hit.label != null && hit.layerTitle != null && hit.label != hit.layerTitle) {
                Text(hit.layerTitle, style = MaterialTheme.typography.bodyMedium, color = Contour.colors.muted)
              }
            }
          }
          if (isPicked) {
            Row(
              Modifier.fillMaxWidth().padding(start = Spacing.gutter, end = Spacing.gutter, bottom = Spacing.s12),
              horizontalArrangement = Arrangement.spacedBy(Spacing.s8),
            ) {
              val box = hit.bounds
              if (box != null) {
                androidx.compose.material3.FilledTonalButton(
                  onClick = {
                    if (before == null) {
                      controller.cameraCenter.value?.let { before = Triple(it, controller.zoom.value, controller.bearing.value) }
                    }
                    controller.fitBounds(box, sheetInsetPx)
                  },
                  modifier = Modifier.weight(1f).heightIn(min = Spacing.touchTarget).testTag("map.under_tap.zoom"),
                ) { Text(stringResource(R.string.map_hit_zoom), maxLines = 1) }
              }
              androidx.compose.material3.FilledTonalButton(
                onClick = { onDetails(hit) },
                modifier = Modifier.weight(1f).heightIn(min = Spacing.touchTarget).testTag("map.under_tap.details"),
              ) { Text(stringResource(R.string.map_hit_details), maxLines = 1) }
              if (box != null) {
                androidx.compose.material3.FilledTonalButton(
                  onClick = { onNavigate(hit) },
                  modifier = Modifier.weight(1f).heightIn(min = Spacing.touchTarget).testTag("map.under_tap.navigate"),
                ) { Text(stringResource(R.string.map_hit_navigate), maxLines = 1) }
              }
            }
          }
        }
      }
    }
  }
}

/** The layer list as a sheet of full-width 56dp switch rows: easy to hit with a glove. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun LayersSheet(
  layers: List<MapLayerSpec>,
  visibility: SnapshotStateMap<String, Boolean>,
  basemaps: List<BasemapOption>,
  availableOffline: Set<String>?,
  currentBasemapId: String?,
  onPickBasemap: (String) -> Unit,
  previews: BasemapPreviews,
  previewCenter: LatLon?,
  onDownloadArea: (() -> Unit)?,
  onOfflineAreas: (() -> Unit)?,
  onZoomTo: (MapLayerSpec) -> Unit,
  onDismiss: () -> Unit,
) {
  // One basemap is not a choice, so the Basemaps tab shows from two. With 40 layers the basemaps would
  // be lost at the bottom of one long list, hence a tab of their own.
  val hasBasemaps = basemaps.size >= 2
  var tab by rememberSaveable { mutableStateOf(0) }
  val onBasemaps = hasBasemaps && tab == 1
  ModalBottomSheet(onDismissRequest = onDismiss, containerColor = Contour.colors.surface1) {
    Column(Modifier.padding(bottom = Spacing.s16)) {
      if (hasBasemaps) {
        TabRow(selectedTabIndex = tab, containerColor = Contour.colors.surface1) {
          Tab(
            selected = tab == 0,
            onClick = { tab = 0 },
            text = { Text(stringResource(R.string.map_layers), style = MaterialTheme.typography.titleMedium) },
            modifier = Modifier.heightIn(min = 56.dp).testTag("map.tab.layers"),
          )
          Tab(
            selected = tab == 1,
            onClick = { tab = 1 },
            text = { Text(stringResource(R.string.map_basemaps), style = MaterialTheme.typography.titleMedium) },
            modifier = Modifier.heightIn(min = 56.dp).testTag("map.tab.basemaps"),
          )
        }
      } else {
        Text(
          stringResource(R.string.map_layers),
          style = MaterialTheme.typography.titleLarge,
          modifier = Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s8),
        )
      }
      if (onBasemaps) {
        BasemapGrid(basemaps, availableOffline, currentBasemapId, onPickBasemap, previews, previewCenter)
      } else {
        Column(Modifier.verticalScroll(rememberScrollState()).testTag("map.layer_list")) {
          val otherLabel = stringResource(R.string.map_legend_other)
          layers.forEach { spec ->
            val shown = visibility[spec.id] ?: spec.visible
            val legend = remember(spec.id, spec.paint, otherLabel) { LayerLegend.of(spec.paint, otherLabel) }
            Row(Modifier.fillMaxWidth().heightIn(min = 56.dp), verticalAlignment = Alignment.CenterVertically) {
              LayerLeadMark(spec, legend, Modifier.padding(start = Spacing.gutter))
              // The name zooms to the layer's extent; the switch alone turns it on and off.
              val zoomLabel = stringResource(R.string.map_layer_zoom_to, spec.title)
              Box(
                Modifier
                  .weight(1f)
                  .heightIn(min = 56.dp)
                  .clickable(onClickLabel = zoomLabel) { onZoomTo(spec) }
                  .padding(start = Spacing.s12)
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
                Switch(checked = shown, onCheckedChange = null, colors = fieldSwitchColors())
              }
            }
            // The classes of a layer drawn by unique values, breaks or time bins, under its name.
            LayerLegendRows(spec, legend, shown, Modifier.padding(start = Spacing.gutter + 14.dp + Spacing.s12, end = Spacing.gutter))
          }
        }
      }
      // Saving maps for use without a signal starts here too: the area on screen, or the list of saved areas.
      if (!hasBasemaps || onBasemaps) {
        Column(Modifier.padding(horizontal = Spacing.gutter, vertical = Spacing.s8), verticalArrangement = Arrangement.spacedBy(Spacing.s8)) {
          onDownloadArea?.let {
            Button(onClick = it, modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("map.layers.download_area")) {
              Text(stringResource(R.string.map_download_area))
            }
          }
          onOfflineAreas?.let {
            OutlinedButton(onClick = it, modifier = Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("map.layers.offline_areas")) {
              Text(stringResource(R.string.map_offline_areas))
            }
          }
        }
      }
    }
  }
}

/** The basemaps as cards, two to a row: a picture of each (when it has one), its name, the chosen one ringed and ticked. */
@Composable
private fun BasemapGrid(
  basemaps: List<BasemapOption>,
  availableOffline: Set<String>?,
  currentBasemapId: String?,
  onPick: (String) -> Unit,
  previews: BasemapPreviews,
  center: LatLon?,
) {
  Column(
    Modifier.verticalScroll(rememberScrollState()).selectableGroup().padding(horizontal = Spacing.gutter, vertical = Spacing.s8).testTag("map.basemap_list"),
    verticalArrangement = Arrangement.spacedBy(Spacing.s12),
  ) {
    basemaps.chunked(2).forEach { pair ->
      Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(Spacing.s12)) {
        pair.forEach { option ->
          BasemapCard(
            option,
            option.id == currentBasemapId,
            availableOffline == null || option.id in availableOffline,
            { onPick(option.id) },
            previews,
            center,
            Modifier.weight(1f),
          )
        }
        // An odd one out keeps its column width instead of stretching across.
        if (pair.size == 1) Spacer(Modifier.weight(1f))
      }
    }
  }
}

@Composable
private fun BasemapCard(
  option: BasemapOption,
  selected: Boolean,
  enabled: Boolean,
  onClick: () -> Unit,
  previews: BasemapPreviews,
  center: LatLon?,
  modifier: Modifier,
) {
  val context = LocalContext.current
  val picture by produceState<ImageBitmap?>(null, option.id, center?.lat, center?.lon) {
    // No place yet means no picture: one made over the open ocean would be kept as that basemap's card.
    if (center != null) value = previews.load(context, option.basemap, center.lat, center.lon)
  }
  val ring = if (selected) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.outlineVariant
  Surface(
    modifier
      .alpha(if (enabled) 1f else 0.4f)
      .selectable(selected = selected, enabled = enabled, role = Role.RadioButton, onClick = onClick)
      .semantics { contentDescription = option.label }
      .testTag("map.basemap.${option.id}"),
    shape = MaterialTheme.shapes.medium,
    color = MaterialTheme.colorScheme.surface,
    border = BorderStroke(if (selected) 3.dp else 1.dp, ring),
  ) {
    Column {
      Box(Modifier.fillMaxWidth().height(88.dp), contentAlignment = Alignment.Center) {
        val image = picture
        if (image != null) {
          // Decorative: the card's own label already names it.
          androidx.compose.foundation.Image(image, contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
        } else {
          // No picture (a vector style, or never fetched and no signal): a plain tile that still reads as a map.
          Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.surfaceVariant), contentAlignment = Alignment.Center) {
            FieldIcon(FieldIcons.layers, null, tint = MaterialTheme.colorScheme.onSurfaceVariant)
          }
        }
        if (selected) {
          Box(
            Modifier.align(Alignment.TopEnd).padding(Spacing.s8).size(24.dp).background(MaterialTheme.colorScheme.primary, CircleShape),
            contentAlignment = Alignment.Center,
          ) {
            FieldIcon(FieldIcons.check, null, tint = MaterialTheme.colorScheme.onPrimary, size = 16.dp)
          }
        }
      }
      Text(
        option.label,
        style = MaterialTheme.typography.bodyMedium,
        maxLines = 2,
        modifier = Modifier.padding(horizontal = Spacing.s12, vertical = Spacing.s8).heightIn(min = 40.dp),
      )
      if (!enabled) {
        Text(
          stringResource(R.string.map_basemap_not_offline),
          style = MaterialTheme.typography.bodySmall,
          color = MaterialTheme.colorScheme.onSurfaceVariant,
          modifier = Modifier.padding(start = Spacing.s12, end = Spacing.s12, bottom = Spacing.s8),
        )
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
