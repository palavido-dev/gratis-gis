// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Badge
import androidx.compose.material3.BadgedBox
import androidx.compose.material3.Button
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
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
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
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import androidx.navigation3.runtime.NavKey
import androidx.navigation3.runtime.entryProvider
import androidx.navigation3.runtime.rememberNavBackStack
import androidx.navigation3.ui.NavDisplay
import androidx.compose.ui.platform.LocalContext
import org.gratisgis.field.BuildConfig
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.core.design.R as Design
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.feature.camera.CameraScreen
import org.gratisgis.field.feature.capture.CaptureOverlay
import org.gratisgis.field.feature.capture.CaptureTemplate
import org.gratisgis.field.feature.capture.CaptureViewModel
import org.gratisgis.field.feature.capture.FieldEnginePlacement
import org.gratisgis.field.feature.capture.LocateRequest
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.MapController
import org.gratisgis.field.feature.forms.FormPlaceholder
import org.gratisgis.field.feature.map.FeatureDetailsPlaceholder
import org.gratisgis.field.feature.map.MapScreen
import org.gratisgis.field.feature.offline.AccountPlaceholder
import org.gratisgis.field.feature.offline.OfflineAreasPlaceholder
import org.gratisgis.field.feature.outbox.OutboxScreen
import org.gratisgis.field.feature.outbox.observeBadge
import org.gratisgis.field.ui.capture.PendingPlacement
import org.gratisgis.field.ui.capture.queuePlacedWithoutForm
import org.gratisgis.field.ui.formcapture.FormCaptureScreen
import org.gratisgis.field.ui.formcapture.FormCaptureViewModel
import org.gratisgis.field.ui.home.HomeScreen
import org.gratisgis.field.ui.home.HomeViewModel

/**
 * The app shell. Signed out, the sign-in screen (1a) from [HomeScreen].
 * Signed in, a Navigation 3 stack whose root is the tab host.
 */
@Composable
fun FieldApp(viewModel: HomeViewModel) {
  val state by viewModel.state.collectAsStateWithLifecycle()
  if (state.signedInAs == null) {
    HomeScreen(viewModel = viewModel)
    return
  }
  val backStack = rememberNavBackStack(Main)
  val pop: () -> Unit = { if (backStack.size > 1) backStack.removeAt(backStack.lastIndex) }
  val app = LocalContext.current.applicationContext as FieldApplication
  NavDisplay(
    backStack = backStack,
    onBack = pop,
    entryProvider = entryProvider {
      entry<Main> { MainTabs(viewModel = viewModel, open = { backStack.add(it) }) }
      entry<FormDestination> { PushedScreen(pop) { FormPlaceholder() } }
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
      entry<OfflineAreasDestination> { PushedScreen(pop) { OfflineAreasPlaceholder() } }
      entry<AccountDestination> { PushedScreen(pop) { AccountPlaceholder() } }
    },
  )
}

/** The bottom navigation and the tab's content (design 1b, 1d, 3a). */
@Composable
private fun MainTabs(viewModel: HomeViewModel, open: (NavKey) -> Unit) {
  var tab by rememberSaveable { mutableStateOf(Tab.Collections) }
  val app = LocalContext.current.applicationContext as FieldApplication
  // Rows not yet sent, for the Outbox tab's badge.
  val unsent by remember(app) { app.outboxEnvironment.observeBadge() }.collectAsStateWithLifecycle(initialValue = 0)
  Scaffold(
    bottomBar = {
      NavigationBar {
        Tab.entries.forEach { t ->
          NavigationBarItem(
            selected = tab == t,
            onClick = { tab = t },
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
      Tab.Collections -> HomeScreen(
        viewModel = viewModel,
        modifier = modifier,
        onTakePhoto = { target -> open(CameraDestination.from(target)) },
      )
      Tab.Map -> MapTab(viewModel, modifier, open)
      Tab.Outbox -> OutboxScreen(app.outboxEnvironment, modifier)
    }
  }
}

/**
 * The Map tab (design 1d, 1e): the map, and over it the capture flow.
 * Add, pick a layer, place the geometry at the crosshair or the GPS
 * fix, fill in the form (a layer with one) and submit; the new feature
 * is on the map at once from the queue. The developer shortcuts sit
 * under the map in debug builds.
 */
@Composable
private fun MapTab(viewModel: HomeViewModel, modifier: Modifier, open: (NavKey) -> Unit) {
  val app = LocalContext.current.applicationContext as FieldApplication
  val state by viewModel.state.collectAsStateWithLifecycle()
  val online by app.connectivity.online.collectAsStateWithLifecycle()
  val scope = rememberCoroutineScope()
  val controller = remember { MapController() }
  val locate = remember { LocateRequest() }
  val captureVm: CaptureViewModel = viewModel(
    factory = viewModelFactory {
      initializer { CaptureViewModel(app.locationSource, FieldEnginePlacement { app.engine.await() }) }
    },
  )

  // The layers of the collection on screen that can take a new feature.
  var shownCollection by remember { mutableStateOf<String?>(null) }
  var layers by remember { mutableStateOf<List<LayerEntity>>(emptyList()) }
  LaunchedEffect(shownCollection) {
    val id = shownCollection
    layers = if (id == null) emptyList() else withContext(Dispatchers.IO) { app.db.layers().forCollection(id) }
    captureVm.setTemplates(
      layers.mapNotNull { l ->
        val kind = GeometryKind.from(l.geometryType)
        if (l.addable && kind != null) CaptureTemplate(l.dataLayerId, l.layerKey, l.label, kind) else null
      },
    )
  }

  // A placed feature waits here until its form is submitted or backed out of.
  var pendingText by rememberSaveable { mutableStateOf<String?>(null) }
  val pending = remember(pendingText) { PendingPlacement.fromJson(pendingText) }
  var error by remember { mutableStateOf<String?>(null) }

  Column(modifier.fillMaxSize()) {
    Box(Modifier.weight(1f)) {
      MapScreen(
        repository = app.mapRepository,
        online = online,
        preferredCollectionId = state.selected?.id,
        controller = controller,
        // M3 opens the details screen from the identify callback; until
        // then the debug shortcut below is the way to reach it.
        onIdentify = { },
        onLocate = locate::trigger,
        onCollectionChanged = { shownCollection = it },
        modifier = Modifier.fillMaxSize(),
      )
      CaptureOverlay(
        viewModel = captureVm,
        location = app.locationSource,
        controller = controller,
        locateRequest = locate,
        onPlaced = { placed ->
          val collectionId = shownCollection ?: return@CaptureOverlay
          val layer = layers.firstOrNull { it.dataLayerId == placed.template.dataLayerId && it.layerKey == placed.template.layerKey }
            ?: return@CaptureOverlay
          val placement = PendingPlacement.of(placed)
          error = null
          if (layer.boundFormItemId != null) {
            pendingText = placement.toJson()
          } else {
            scope.launch {
              try {
                queuePlacedWithoutForm(app, collectionId, layer, placement)
                controller.refreshLayer(layer.dataLayerId, layer.layerKey)
              } catch (t: Throwable) {
                error = t.message ?: t.toString()
              }
            }
          }
        },
      )
      error?.let {
        Text(
          it,
          color = MaterialTheme.colorScheme.error,
          modifier = Modifier.align(Alignment.TopCenter).padding(top = 96.dp).testTag("capture.error"),
        )
      }

      val collectionId = shownCollection
      val layer = pending?.let { p -> layers.firstOrNull { it.dataLayerId == p.dataLayerId && it.layerKey == p.layerKey } }
      if (pending != null && collectionId != null && layer != null && layer.boundFormItemId != null) {
        val close = {
          pendingText = null
          controller.refreshLayer(layer.dataLayerId, layer.layerKey)
        }
        val formVm: FormCaptureViewModel = viewModel(
          key = "map-form:${pending.id}",
          factory = viewModelFactory {
            initializer {
              FormCaptureViewModel(
                this[APPLICATION_KEY] as Application,
                collectionId = collectionId,
                formId = layer.boundFormItemId!!,
                layer = layer,
                existingDraftId = pending.id,
                geometry = pending.geometry,
                gpsFix = pending.fix,
                keepDraft = false,
              )
            }
          },
        )
        BackHandler { formVm.leave { close() } }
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
          )
        }
      }
    }
    // Developer shortcuts: never in a release build (it would reach
    // the crew). Debug builds, the emulator tests and the CI APK keep them.
    if (BuildConfig.DEBUG) DestinationShortcuts(open)
  }
}

/**
 * Buttons that push each pushed destination, so every one can be
 * reached (and tested) before the screens that really lead there exist.
 * Each brief deletes the button its own flow replaces: M1's add button
 * for the form, M1's identify tap
 * for feature details, and O2's collection menu for offline areas and
 * account. Remove this composable when the list is empty. Shown in debug
 * builds only.
 */
@Composable
private fun DestinationShortcuts(open: (NavKey) -> Unit) {
  // One row under the map, so the map keeps the screen. Debug builds only.
  Row(horizontalArrangement = Arrangement.spacedBy(Spacing.s4), modifier = Modifier.fillMaxWidth()) {
    Shortcut("shortcut.form", Design.string.screen_form) { open(FormDestination) }
    Shortcut("shortcut.feature_details", Design.string.screen_feature_details) { open(FeatureDetailsDestination) }
    Shortcut("shortcut.offline_areas", Design.string.screen_offline_areas) { open(OfflineAreasDestination) }
    Shortcut("shortcut.account", Design.string.screen_account) { open(AccountDestination) }
  }
}

@Composable
private fun RowScope.Shortcut(tag: String, label: Int, onClick: () -> Unit) {
  Button(
    onClick = onClick,
    modifier = Modifier.weight(1f).testTag(tag),
    contentPadding = PaddingValues(horizontal = Spacing.s4),
  ) { Text(stringResource(label), maxLines = 1) }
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
