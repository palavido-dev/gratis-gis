// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Icon
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import android.app.Application
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.ViewModelProvider.AndroidViewModelFactory.Companion.APPLICATION_KEY
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import androidx.navigation3.runtime.NavKey
import androidx.navigation3.runtime.entryProvider
import androidx.navigation3.runtime.rememberNavBackStack
import androidx.navigation3.runtime.rememberSaveableStateHolderNavEntryDecorator
import androidx.lifecycle.viewmodel.navigation3.rememberViewModelStoreNavEntryDecorator
import androidx.navigation3.ui.NavDisplay
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.device.gnss.LocationInstrumentsScreen
import org.gratisgis.field.feature.camera.CameraScreen
import org.gratisgis.field.feature.capture.CaptureOverlay
import org.gratisgis.field.feature.capture.CapturePhase
import org.gratisgis.field.feature.capture.CaptureTemplate
import org.gratisgis.field.feature.capture.CaptureViewModel
import org.gratisgis.field.feature.capture.FieldEnginePlacement
import org.gratisgis.field.feature.capture.LocateRequest
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.MapController
import org.gratisgis.field.feature.map.FeatureDetailsPlaceholder
import org.gratisgis.field.feature.map.MapScreen
import org.gratisgis.field.feature.offline.AccountScreen
import org.gratisgis.field.feature.offline.OfflineAreasScreen
import org.gratisgis.field.feature.outbox.OutboxScreen
import org.gratisgis.field.feature.outbox.observeBadge
import org.gratisgis.field.ui.capture.PendingPlacement
import org.gratisgis.field.ui.details.FeatureHost
import org.gratisgis.field.ui.details.FeatureMode
import org.gratisgis.field.ui.details.FeatureRef
import org.gratisgis.field.ui.formcapture.FormCaptureScreen
import org.gratisgis.field.ui.formcapture.FormCaptureViewModel
import org.gratisgis.field.core.design.R as Design
import org.gratisgis.field.core.database.DraftEntity
import org.gratisgis.field.ui.collection.CollectionScreen
import org.gratisgis.field.ui.collection.CollectionViewModel
import org.gratisgis.field.ui.home.CollectionsScreen
import org.gratisgis.field.ui.home.HomeViewModel
import org.gratisgis.field.ui.home.SignInScreen
import androidx.compose.runtime.produceState
import androidx.activity.compose.BackHandler

/**
 * The app shell. Signed out, the sign-in screen (1a). Signed in, a
 * Navigation 3 stack whose root is the tab host.
 */
@Composable
fun FieldApp(viewModel: HomeViewModel) {
  val state by viewModel.state.collectAsStateWithLifecycle()
  if (state.signedInAs == null) {
    SignInScreen(viewModel = viewModel)
    return
  }
  val backStack = rememberNavBackStack(Main)
  val pop: () -> Unit = { if (backStack.size > 1) backStack.removeAt(backStack.lastIndex) }
  val app = LocalContext.current.applicationContext as FieldApplication
  // The tab and the feature being filled in outlive the pushed screens
  // (a collection page, the camera) that sit on top of them.
  var tab by rememberSaveable { mutableStateOf(Tab.Collections) }
  var pendingText by rememberSaveable { mutableStateOf<String?>(null) }
  // The feature tapped on the map, and what is being done with it.
  var featureText by rememberSaveable { mutableStateOf<String?>(null) }
  NavDisplay(
    backStack = backStack,
    onBack = pop,
    // A pushed screen's view models go when it is popped, so a page
    // reopened later starts from what is on the device now.
    entryDecorators = listOf(
      rememberSaveableStateHolderNavEntryDecorator(),
      rememberViewModelStoreNavEntryDecorator(),
    ),
    entryProvider = entryProvider {
      entry<Main> {
        MainTabs(
          viewModel = viewModel,
          tab = tab,
          onTab = { tab = it },
          pendingText = pendingText,
          onPending = { pendingText = it },
          featureText = featureText,
          onFeature = { featureText = it },
          open = { backStack.add(it) },
        )
      }
      entry<CollectionDestination> { key ->
        val item = state.collections.firstOrNull { it.id == key.collectionId }
        if (item == null) {
          // Nothing to show until the list is there (after a restart it loads a moment late);
          // a list that loads without this collection means it is gone.
          if (state.collections.isNotEmpty()) LaunchedEffect(Unit) { pop() }
        } else {
          PushedScreen(pop) {
            val collectionVm: CollectionViewModel = viewModel(
              key = item.id,
              factory = viewModelFactory {
                initializer { CollectionViewModel(app, item) }
              },
            )
            CollectionScreen(
              viewModel = collectionVm,
              onOpenMap = {
                viewModel.select(item)
                tab = Tab.Map
                pop()
              },
              onOpenOfflineAreas = { backStack.add(OfflineAreasDestination(item.id)) },
              onResumeDraft = { draft: DraftEntity ->
                PendingPlacement.fromDraft(draft)?.let {
                  viewModel.select(item)
                  pendingText = it.toJson()
                  tab = Tab.Map
                  pop()
                }
              },
            )
          }
        }
      }
      entry<CameraDestination> { key ->
        PushedScreen(pop) {
          val account = app.accountScope()
          if (account != null) {
            CameraScreen(
              target = key.toTarget(),
              account = account,
              store = app.blobStore,
              results = app.photoResults,
              onDone = pop,
            )
          } else {
            // Not reachable while signed in; keeps the destination's tag either way.
            Box(Modifier.fillMaxSize().testTag("screen.camera"))
          }
        }
      }
      entry<FeatureDetailsDestination> { PushedScreen(pop) { FeatureDetailsPlaceholder() } }
      entry<OfflineAreasDestination> { key ->
        val item = state.collections.firstOrNull { it.id == key.collectionId }
        if (item == null) {
          if (state.collections.isNotEmpty()) LaunchedEffect(Unit) { pop() }
        } else {
          PushedScreen(pop) { OfflineAreasScreen(app.offlineEnvironment, item) }
        }
      }
      entry<AccountDestination> {
        var confirmSignOut by remember { mutableStateOf(false) }
        val unsent by remember(app) { app.outboxEnvironment.observeBadge() }.collectAsStateWithLifecycle(initialValue = 0)
        if (confirmSignOut) {
          SignOutDialog(
            unsentEdits = unsent,
            onConfirm = {
              confirmSignOut = false
              viewModel.signOut()
            },
            onCancel = { confirmSignOut = false },
          )
        }
        PushedScreen(pop) { AccountScreen(app.offlineEnvironment, onSignOut = { confirmSignOut = true }) }
      }
      entry<LocationInstrumentsDestination> { PushedScreen(pop) { LocationInstrumentsScreen(app.instruments) } }
    },
  )
}

/** The bottom navigation and the tab's content (design 1b, 1d, 3a). */
@Composable
private fun MainTabs(
  viewModel: HomeViewModel,
  tab: Tab,
  onTab: (Tab) -> Unit,
  pendingText: String?,
  onPending: (String?) -> Unit,
  featureText: String?,
  onFeature: (String?) -> Unit,
  open: (NavKey) -> Unit,
) {
  val app = LocalContext.current.applicationContext as FieldApplication
  // Rows not yet sent, for the Outbox tab's badge.
  val unsent by remember(app) { app.outboxEnvironment.observeBadge() }.collectAsStateWithLifecycle(initialValue = 0)
  Scaffold(
    bottomBar = {
      // No tabs while a feature's form is open: switching away (or resuming
      // another draft) would replace the form without closing it. The same
      // goes for editing a feature that was tapped; its details sheet leaves them.
      val editing = FeatureRef.fromJson(featureText)?.mode.let { it == FeatureMode.Edit || it == FeatureMode.Move }
      if (pendingText == null && !editing) NavigationBar {
        Tab.entries.forEach { t ->
          NavigationBarItem(
            selected = tab == t,
            onClick = { onTab(t) },
            icon = {
              if (t == Tab.Outbox && unsent > 0) {
                BadgedBox(badge = { Badge(Modifier.testTag("badge.outbox")) { Text(unsent.toString()) } }) {
                  Icon(painterResource(t.icon), contentDescription = null)
                }
              } else {
                Icon(painterResource(t.icon), contentDescription = null)
              }
            },
            label = { Text(stringResource(t.label)) },
            modifier = Modifier.testTag(t.testTag),
          )
        }
      }
    },
  ) { inner ->
    val modifier = Modifier.padding(inner)
    when (tab) {
      Tab.Collections -> CollectionsScreen(
        viewModel = viewModel,
        onOpen = { item ->
          viewModel.select(item)
          open(CollectionDestination(item.id))
        },
        onOpenAccount = { open(AccountDestination) },
        modifier = modifier,
      )
      Tab.Map -> MapTab(viewModel, modifier, pendingText, onPending, featureText, onFeature, open)
      Tab.Outbox -> OutboxScreen(app.outboxEnvironment, modifier)
    }
  }
}

/**
 * The Map tab (design 1d, 1e): the map, and over it the capture flow.
 * Add, pick a layer, place the geometry at the crosshair or the GPS
 * fix, fill in the form (a layer with one) and submit; the new feature
 * is on the map at once from the queue. Backing out of the form keeps
 * the feature as a draft, place and answers, on its collection's page.
 */
@Composable
private fun MapTab(
  viewModel: HomeViewModel,
  modifier: Modifier,
  pendingText: String?,
  onPending: (String?) -> Unit,
  featureText: String?,
  onFeature: (String?) -> Unit,
  open: (NavKey) -> Unit,
) {
  val app = LocalContext.current.applicationContext as FieldApplication
  val scope = rememberCoroutineScope()
  val state by viewModel.state.collectAsStateWithLifecycle()
  val online by app.connectivity.online.collectAsStateWithLifecycle()
  val controller = remember { MapController() }
  val locate = remember { LocateRequest() }
  val captureVm: CaptureViewModel = viewModel(
    factory = viewModelFactory {
      initializer { CaptureViewModel(app.locationSource, FieldEnginePlacement { app.engine.await() }) }
    },
  )

  // The layers of the collection on screen that can take a new feature.
  var shownCollection by remember { mutableStateOf<String?>(null) }
  LaunchedEffect(shownCollection) {
    val id = shownCollection
    // Only this account's downloaded copy offers Add. A collection drawn online-only,
    // or another account's cached copy on the same device, offers none.
    val layers = if (id == null) emptyList() else withContext(Dispatchers.IO) {
      val scope = app.accountScope()
      val row = app.db.collections().get(id)
      if (scope != null && row != null && scope.ownsCollection(row) && row.downloadedAt != null) app.db.layers().forCollection(id) else emptyList()
    }
    captureVm.setTemplates(
      layers.mapNotNull { l ->
        val kind = GeometryKind.from(l.geometryType)
        if (l.addable && kind != null) CaptureTemplate(l.dataLayerId, l.layerKey, l.label, kind) else null
      },
    )
  }

  // A placed feature waits here until its form is submitted or left as a draft.
  val pending = remember(pendingText) { PendingPlacement.fromJson(pendingText) }
  val pendingLayer by produceState<LayerEntity?>(null, pending?.id) {
    value = pending?.let { p ->
      withContext(Dispatchers.IO) { app.db.layers().get(p.collectionId, p.dataLayerId, p.layerKey) }
    }
  }

  val featureRef = remember(featureText) { FeatureRef.fromJson(featureText) }

  Box(modifier.fillMaxSize()) {
    MapScreen(
      repository = app.mapRepository,
      online = online,
      preferredCollectionId = state.selected?.id,
      controller = controller,
      // A tap on a feature opens its details, unless a form or another feature is already open.
      onIdentify = { hit ->
        val collection = shownCollection
        if (collection != null && pending == null && (featureRef == null || featureRef.mode == FeatureMode.Details) && captureVm.state.value.phase == CapturePhase.Idle) {
          onFeature(FeatureRef(collection, hit.dataLayerId, hit.layerKey, hit.globalId, swatch = hit.swatch).toJson())
        }
      },
      onLocate = locate::trigger,
      onCollectionChanged = { shownCollection = it },
      onOpenCollection = { id -> open(CollectionDestination(id)) },
      modifier = Modifier.fillMaxSize(),
    )
    CaptureOverlay(
      viewModel = captureVm,
      location = app.locationSource,
      controller = controller,
      locateRequest = locate,
      onPlaced = { placed ->
        shownCollection?.let { onPending(PendingPlacement.of(placed, it).toJson()) }
      },
      onOpenLocation = { open(LocationInstrumentsDestination) },
      showAdd = featureRef == null,
    )

    if (featureRef != null && pending == null) {
      FeatureHost(
        ref = featureRef,
        controller = controller,
        onChange = { next -> onFeature(next?.toJson()) },
        onTakePhoto = { target -> open(CameraDestination.from(target)) },
      )
    }

    val layer = pendingLayer
    if (pending != null && layer != null) {
      val close = {
        onPending(null)
        controller.refreshLayer(layer.dataLayerId, layer.layerKey)
      }
      val formVm: FormCaptureViewModel = viewModel(
        key = "map-form:${pending.id}:${pending.openId}",
        factory = viewModelFactory {
          initializer {
            FormCaptureViewModel(
              app,
              collectionId = pending.collectionId,
              formId = layer.boundFormItemId,
              layer = layer,
              existingDraftId = pending.id,
              geometry = pending.geometry,
              gpsFix = pending.fix,
            )
          }
        },
      )
      // Backing out keeps the feature as a draft; nothing is asked. Throwing it away is asked.
      BackHandler { formVm.leave { close() } }
      var confirmDiscard by remember(pending.openId) { mutableStateOf(false) }
      var photosToLose by remember(pending.openId) { mutableStateOf(0) }
      if (confirmDiscard) {
        DiscardDraftDialog(
          photoCount = photosToLose,
          onConfirm = {
            confirmDiscard = false
            formVm.discard { close() }
          },
          onCancel = { confirmDiscard = false },
        )
      }
      val askDiscard: () -> Unit = {
        scope.launch {
          photosToLose = formVm.photoCount()
          confirmDiscard = true
        }
      }
      Surface(
        Modifier
          .fillMaxSize()
          // The map is still under the form: do not let a touch on empty form reach it.
          .pointerInput(Unit) {
            awaitPointerEventScope {
              while (true) awaitPointerEvent().changes.forEach { it.consume() }
            }
          }
          .testTag("capture.form"),
        color = MaterialTheme.colorScheme.background,
      ) {
        FormCaptureScreen(
          formVm,
          onBack = { formVm.leave { close() } },
          onSubmitted = { close() },
          onTakePhoto = { target -> open(CameraDestination.from(target)) },
          onDiscard = askDiscard,
        )
      }
    }
  }
}

/** A pushed screen with a Back button. Each real screen brings its own top bar later. */
@Composable
private fun PushedScreen(onBack: () -> Unit, content: @Composable () -> Unit) {
  Column(Modifier.fillMaxSize().safeDrawingPadding()) {
    TextButton(onClick = onBack, modifier = Modifier.testTag("nav.back")) {
      Text(stringResource(Design.string.nav_back))
    }
    content()
  }
}
