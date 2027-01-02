// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui

import androidx.compose.foundation.layout.Box
import org.gratisgis.field.core.design.FieldHeader
import org.gratisgis.field.core.design.Spacing
import org.gratisgis.field.core.design.headerBottom
import org.gratisgis.field.feature.outbox.observeRows
import org.gratisgis.field.feature.outbox.OutboxModel
import org.gratisgis.field.core.design.Handedness
import org.gratisgis.field.core.design.LocalHandedness
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.systemBars
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import android.app.Application
import android.widget.Toast
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.launch
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.foundation.layout.padding
import androidx.compose.ui.Alignment
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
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
import androidx.compose.foundation.layout.offset
import androidx.compose.runtime.DisposableEffect
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import org.gratisgis.field.feature.map.RecordsInView
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.ui.recent.RecentSheet
import org.gratisgis.field.ui.recent.SubmissionsScreen
import org.gratisgis.field.ui.formcapture.FormLocationBar
import org.gratisgis.field.core.location.GpsBanners
import org.gratisgis.field.feature.capture.Reticle
import org.gratisgis.field.feature.capture.R as CaptureR
import org.gratisgis.field.feature.capture.Geometries
import org.gratisgis.field.feature.capture.Measure
import org.gratisgis.field.core.design.SheetSnap
import org.gratisgis.field.core.design.FieldSheet
import org.gratisgis.field.core.database.LayerEntity
import org.gratisgis.field.device.gnss.LocationInstrumentsScreen
import org.gratisgis.field.feature.camera.CameraScreen
import org.gratisgis.field.feature.camera.MediaStoreGalleryCopy
import androidx.compose.ui.graphics.Color
import org.gratisgis.field.feature.camera.GeoFix
import org.gratisgis.field.feature.camera.FixProvider
import androidx.core.view.WindowCompat
import androidx.compose.ui.platform.LocalView
import org.gratisgis.field.feature.capture.CaptureOverlay
import org.gratisgis.field.feature.capture.CapturePhase
import org.gratisgis.field.feature.capture.CaptureTemplate
import org.gratisgis.field.feature.capture.CaptureViewModel
import org.gratisgis.field.feature.capture.StreamKeepAlive
import org.gratisgis.field.device.gnss.StreamKeepAliveHost
import org.gratisgis.field.feature.capture.FieldEnginePlacement
import org.gratisgis.field.feature.capture.LocateRequest
import org.gratisgis.field.feature.map.GeometryKind
import org.gratisgis.field.feature.map.MapLayerSpec
import org.gratisgis.field.feature.map.MapController
import org.gratisgis.field.feature.map.FeatureDetailsPlaceholder
import org.gratisgis.field.feature.map.MapScreen
import org.gratisgis.field.feature.offline.AccountScreen
import org.gratisgis.field.ui.about.AboutScreen
import org.gratisgis.field.feature.offline.OfflineAreasScreen
import org.gratisgis.field.feature.outbox.OutboxScreen
import org.gratisgis.field.feature.outbox.observeBadge
import org.gratisgis.field.feature.capture.FilePlacementCheckpoints
import org.gratisgis.field.ui.capture.PendingPlacement
import org.gratisgis.field.ui.details.FeatureHost
import org.gratisgis.field.feature.sync.CollectionFieldAccess
import org.gratisgis.field.feature.sync.RelatedLinks
import org.gratisgis.field.feature.sync.RelatedParent
import org.gratisgis.field.ui.details.FeatureMode
import org.gratisgis.field.ui.details.FeatureRef
import org.gratisgis.field.ui.scan.ScanToFind
import org.gratisgis.field.ui.formcapture.FormCaptureScreen
import org.gratisgis.field.ui.formcapture.FormCaptureViewModel
import org.gratisgis.field.ui.voice.HandsFreeBar
import org.gratisgis.field.ui.voice.HandsFreeProblemDialog
import org.gratisgis.field.ui.voice.HandsFreeSession
import org.gratisgis.field.ui.voice.rememberHandsFree
import org.gratisgis.field.core.design.R as Design
import org.gratisgis.field.core.database.DraftEntity
import org.gratisgis.field.ui.collection.CollectionScreen
import org.gratisgis.field.ui.collection.CollectionViewModel
import org.gratisgis.field.ui.home.CollectionsScreen
import org.gratisgis.field.ui.home.HomeViewModel
import org.gratisgis.field.ui.home.SignInScreen
import androidx.compose.runtime.produceState
import org.gratisgis.field.ui.inview.RecordsInViewSheet
import org.gratisgis.field.ui.offlinearea.DownloadAreaSheet
import org.gratisgis.field.ui.inview.RecordsInViewState
import androidx.activity.compose.BackHandler

/**
 * The app shell. Signed out, the sign-in screen (1a). Signed in, a
 * Navigation 3 stack whose root is the tab host.
 */
@Composable
fun FieldApp(viewModel: HomeViewModel) {
  val state by viewModel.state.collectAsStateWithLifecycle()
  var openOutboxAfterSwitchNotice by remember { mutableStateOf(false) }
  val addressOffer by viewModel.addressOffer.collectAsStateWithLifecycle()
  addressOffer?.let { offer ->
    // Work made on another address of this portal. Nothing moves until the person says so, and the answer names both addresses.
    androidx.compose.material3.AlertDialog(
      onDismissRequest = {},
      title = { androidx.compose.material3.Text(stringResource(R.string.address_move_title)) },
      text = {
        androidx.compose.material3.Text(
          stringResource(R.string.address_move_body, offer.items, offer.from, offer.to),
          modifier = Modifier.testTag("address_move.body"),
        )
      },
      confirmButton = {
        androidx.compose.material3.TextButton(onClick = { viewModel.sendWorkHere(offer) }, modifier = Modifier.testTag("address_move.send")) {
          androidx.compose.material3.Text(stringResource(R.string.address_move_send))
        }
      },
      dismissButton = {
        androidx.compose.material3.TextButton(onClick = { viewModel.keepWorkThere(offer) }, modifier = Modifier.testTag("address_move.keep")) {
          androidx.compose.material3.Text(stringResource(R.string.address_move_keep))
        }
      },
    )
  }
  state.pendingSwitch?.takeIf { !it.dismissed }?.let { p ->
    // Device management now requires another portal. Work waiting for this one is not stranded: the notice can be closed
    // (it comes back on each resume), and nothing is deleted whichever way it ends.
    if (p.confirming) {
      androidx.compose.material3.AlertDialog(
        onDismissRequest = viewModel::cancelSwitchAnyway,
        title = { androidx.compose.material3.Text(stringResource(R.string.managed_switch_anyway)) },
        text = { androidx.compose.material3.Text(stringResource(R.string.managed_switch_confirm, p.waiting + p.drafts, p.newHost)) },
        confirmButton = {
          androidx.compose.material3.TextButton(onClick = viewModel::switchAnyway, modifier = Modifier.testTag("managed.switch_confirm")) {
            androidx.compose.material3.Text(stringResource(R.string.managed_switch_anyway))
          }
        },
        dismissButton = {
          androidx.compose.foundation.layout.Row {
            androidx.compose.material3.TextButton(onClick = viewModel::saveCopyForSwitch) { androidx.compose.material3.Text(stringResource(R.string.managed_switch_save_copy)) }
            androidx.compose.material3.TextButton(onClick = viewModel::cancelSwitchAnyway) { androidx.compose.material3.Text(stringResource(R.string.dialog_cancel)) }
          }
        },
      )
    } else {
      val res = LocalContext.current.resources
      var more by rememberSaveable { mutableStateOf(false) }
      androidx.compose.material3.AlertDialog(
        onDismissRequest = viewModel::dismissSwitchNotice,
        title = { androidx.compose.material3.Text(stringResource(R.string.managed_switch_title)) },
        text = {
          androidx.compose.foundation.layout.Column(verticalArrangement = androidx.compose.foundation.layout.Arrangement.spacedBy(4.dp)) {
            // One short message, with no zero counts.
            androidx.compose.material3.Text(
              listOfNotNull(
                stringResource(R.string.managed_switch_intro, p.newHost),
                if (p.waiting > 0) res.getQuantityString(R.plurals.managed_switch_changes, p.waiting, p.waiting, p.oldHost) else null,
                if (p.drafts > 0) res.getQuantityString(R.plurals.managed_switch_forms, p.drafts, p.drafts) else null,
                if (p.unreachable && !p.needsSignIn) stringResource(R.string.managed_switch_unreachable, p.oldHost) else null,
              ).joinToString(" "),
            )
            if (more) {
              androidx.compose.material3.TextButton(onClick = { openOutboxAfterSwitchNotice = true; viewModel.dismissSwitchNotice() }, modifier = Modifier.testTag("managed.open_unsent")) {
                androidx.compose.material3.Text(stringResource(R.string.managed_switch_open_unsent))
              }
              androidx.compose.material3.TextButton(onClick = viewModel::saveCopyForSwitch, modifier = Modifier.testTag("managed.save_copy")) {
                androidx.compose.material3.Text(stringResource(R.string.managed_switch_save_copy))
              }
              androidx.compose.material3.TextButton(onClick = viewModel::askSwitchAnyway, modifier = Modifier.testTag("managed.switch_anyway")) {
                androidx.compose.material3.Text(stringResource(R.string.managed_switch_anyway))
              }
            } else {
              androidx.compose.material3.TextButton(onClick = { more = true }, modifier = Modifier.testTag("managed.more")) {
                androidx.compose.material3.Text(stringResource(R.string.managed_switch_more))
              }
            }
          }
        },
        confirmButton = {
          // One main button: Send now, or Sign in again when the old sign-in has expired.
          if (p.needsSignIn) {
            androidx.compose.material3.Button(onClick = viewModel::signInAgainForSwitch, modifier = Modifier.testTag("managed.sign_in_again")) {
              androidx.compose.material3.Text(stringResource(R.string.managed_switch_sign_in_again, p.oldHost))
            }
          } else {
            androidx.compose.material3.Button(onClick = viewModel::sendNowForSwitch, modifier = Modifier.testTag("managed.send_now")) {
              androidx.compose.material3.Text(stringResource(R.string.managed_switch_send))
            }
          }
        },
        dismissButton = {
          androidx.compose.material3.TextButton(onClick = viewModel::dismissSwitchNotice, modifier = Modifier.testTag("managed.close")) {
            androidx.compose.material3.Text(stringResource(R.string.managed_switch_close))
          }
        },
      )
    }
  }
  if (state.signedInAs == null) {
    SignInScreen(viewModel = viewModel)
    return
  }
  val backStack = rememberNavBackStack(Main)
  androidx.compose.runtime.LaunchedEffect(openOutboxAfterSwitchNotice) {
    if (openOutboxAfterSwitchNotice) {
      backStack.add(OutboxDestination)
      openOutboxAfterSwitchNotice = false
    }
  }
  val pop: () -> Unit = { if (backStack.size > 1) backStack.removeAt(backStack.lastIndex) }
  val app = LocalContext.current.applicationContext as FieldApplication
  // The tab and the feature being filled in outlive the pushed screens
  // (a collection page, the camera) that sit on top of them.
  var home by rememberSaveable { mutableStateOf(HomeSurface.Collections) }
  var pendingText by rememberSaveable { mutableStateOf<String?>(null) }
  // Set by the collection page's Download and by Offline areas: the map opens with "Download this area" up.
  var openDownload by rememberSaveable { mutableStateOf(false) }
  // The feature tapped on the map, and what is being done with it.
  var featureText by rememberSaveable { mutableStateOf<String?>(null) }
  Box(Modifier.fillMaxSize()) {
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
          home = home,
          onHome = { home = it },
          pendingText = pendingText,
          onPending = { pendingText = it },
          openDownload = openDownload,
          onDownloadHandled = { openDownload = false },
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
          // The page carries the name itself, once, as a large title that wraps; the bar above has only Back.
          PushedScreen("", pop) {
            val collectionVm: CollectionViewModel = viewModel(
              key = item.id,
              factory = viewModelFactory {
                initializer { CollectionViewModel(app, item) }
              },
            )
            val online by app.connectivity.online.collectAsStateWithLifecycle()
            CollectionScreen(
              viewModel = collectionVm,
              online = online,
              onOpenMap = {
                viewModel.select(item)
                home = HomeSurface.Map
                pop()
              },
              scrollToDrafts = key.showDrafts,
              onOpenOfflineAreas = { backStack.add(OfflineAreasDestination(item.id)) },
              onOpenDownloadArea = {
                viewModel.select(item)
                openDownload = true
                home = HomeSurface.Map
                pop()
              },
              // Only while this page is the screen showing: a fetch that ends after the person went on to another screen opens nothing over it.
              onNewRecord = { layer -> if (backStack.lastOrNull() == key) backStack.add(FormEntryDestination(item.id, layer.dataLayerId, layer.layerKey)) },
              onOpenOutbox = { backStack.add(CollectionOutboxDestination(item.id)) },
              onOpenSubmissions = { backStack.add(SubmissionsDestination(item.id)) },
              onOpenTap = { backStack.add(TapDestination(item.id)) },
              onPreviewDraft = { draft: DraftEntity ->
                // The map opens on the draft's place with its shape drawn and its answers, with Continue or Discard.
                viewModel.select(item)
                org.gratisgis.field.ui.draftpreview.DraftPreviewRequest.id.value = draft.id
                home = HomeSurface.Map
                pop()
              },
              onResumeDraft = { draft: DraftEntity ->
                val tableKey = draft.dataLayerId?.let { dl -> draft.layerKey?.let { lk -> dl to lk } }
                if (draft.geometryJson == null && tableKey != null) {
                  // A record on a table has no place: its form opens full screen, not over the map.
                  backStack.add(FormEntryDestination(item.id, tableKey.first, tableKey.second, draft.id))
                } else PendingPlacement.fromDraft(draft)?.let {
                  viewModel.select(item)
                  pendingText = it.toJson()
                  home = HomeSurface.Map
                  pop()
                }
              },
            )
          }
        }
      }
      entry<TapDestination> { key ->
        PushedScreen(stringResource(R.string.tap_open), pop) {
          val tapVm: org.gratisgis.field.ui.tap.TapViewModel = viewModel(
            key = "tap:${key.collectionId}",
            factory = viewModelFactory {
              initializer { org.gratisgis.field.ui.tap.TapViewModel(app, key.collectionId) }
            },
          )
          org.gratisgis.field.ui.tap.TapScreen(app, tapVm)
        }
      }
      entry<SubmissionsDestination> { key ->
        PushedScreen(stringResource(R.string.submissions_title), pop) {
          SubmissionsScreen(
            app = app,
            collectionId = key.collectionId,
            onOpen = { row -> backStack.add(SubmissionDestination(key.collectionId, row.dataLayerId, row.layerKey, row.globalId)) },
            onOpenOutbox = { backStack.add(OutboxDestination) },
          )
        }
      }
      entry<SubmissionDestination> { key ->
        // A table record has no map. The details sheet needs a controller only for a vertex move or a zoom,
        // which a record with no geometry never asks for, so a bare one stands in.
        val controller = remember { org.gratisgis.field.feature.map.MapController() }
        var ref by remember(key) {
          mutableStateOf<FeatureRef?>(FeatureRef(key.collectionId, key.dataLayerId, key.layerKey, key.globalId))
        }
        PushedScreen("", pop) {
          ref?.let { current ->
            FeatureHost(
              ref = current,
              controller = controller,
              onChange = { next -> if (next == null) pop() else ref = next },
              onTakePhoto = { target -> backStack.add(CameraDestination.from(target)) },
              onAddRelated = { backStack.add(it) },
            )
          }
        }
      }
      entry<FormEntryDestination> { key ->
        val layer by produceState<LayerEntity?>(null, key) {
          value = withContext(Dispatchers.IO) { app.db.layers().get(key.collectionId, key.dataLayerId, key.layerKey) }
        }
        val l = layer
        // The form draws its own header (Back, title, Discard): a second one above it would be two Back controls.
        PushedScreen("", pop, header = false) {
          if (l != null) FormEntry(app, key, l, pop, open = { backStack.add(it) })
        }
      }
      entry<CameraDestination> { key ->
        PushedScreen(null, pop) {
          val account = app.accountScope()
          if (account != null) {
            // Position is foreground only, so the camera keeps the receiver on while it is open, and a
            // photo is stamped with the live fix (never an old one, which would put the wrong site on it).
            DisposableEffect(Unit) {
              val hold = app.locationSource.hold()
              onDispose { hold.close() }
            }
            val fixes = remember {
              FixProvider {
                val fix = app.locationSource.state.value.fix
                if (fix == null || GpsBanners.isStale(fix, app.locationSource.nowElapsedMs())) null
                else GeoFix(fix.lat, fix.lon, fix.accuracyM?.toFloat())
              }
            }
            CameraScreen(
              target = key.toTarget(),
              account = account,
              store = app.blobStore,
              results = app.photoResults,
              onDone = pop,
              fixes = fixes,
              gallery = { if (app.settings.saveToGallery && app.managedConfig().allowGalleryCopy) MediaStoreGalleryCopy(app.contentResolver) else null },
            )
          } else {
            // Not reachable while signed in; keeps the destination's tag either way.
            Box(Modifier.fillMaxSize().testTag("screen.camera"))
          }
        }
      }
      entry<FeatureDetailsDestination> { PushedScreen("", pop) { FeatureDetailsPlaceholder() } }
      entry<OfflineAreasDestination> { key ->
        val item = state.collections.firstOrNull { it.id == key.collectionId }
        if (item == null) {
          if (state.collections.isNotEmpty()) LaunchedEffect(Unit) { pop() }
        } else {
          PushedScreen("", pop) {
            OfflineAreasScreen(
              app.offlineEnvironment,
              item,
              onDownloadArea = {
                // The map is under this stack: back to it, with the sheet up.
                viewModel.select(item)
                openDownload = true
                home = HomeSurface.Map
                while (backStack.size > 1) backStack.removeAt(backStack.lastIndex)
              },
            )
          }
        }
      }
      entry<AccountDestination> {
        var confirmSignOut by remember { mutableStateOf(false) }
        var switchTo by remember { mutableStateOf<org.gratisgis.field.feature.offline.SavedPortal?>(null) }
        val homeState by viewModel.state.collectAsStateWithLifecycle()
        // With the session gone there is no account scope, so the badge reads 0: count the last person's waiting work for the warning.
        val unsent by remember(app) {
          kotlinx.coroutines.flow.combine(app.outboxEnvironment.observeBadge(), app.db.queue().observeAll(), app.db.blobs().observeEvery()) { badge, queue, blobs ->
            val gone = if (app.accountScope() == null) viewModel.lastScope else null
            if (gone == null) badge
            else queue.count { gone.ownsQueueRow(it) && it.syncStatus != "synced" } +
              org.gratisgis.field.core.database.PhotosWaiting.items(gone, queue, blobs)
          }
        }.collectAsStateWithLifecycle(initialValue = 0)
        // Drafts not finished stay on the phone under the account too: the notice says so, so nobody hands the phone on thinking all was sent.
        val unfinishedDrafts by remember(app) {
          // Edits left unfinished on a record count with them.
          app.db.drafts().observeAll().combine(app.db.forms().observeCountWithPrefix(org.gratisgis.field.core.database.EditDraftKeys.ROOT)) { rows, _ ->
            (app.accountScope() ?: viewModel.lastScope)?.let { s ->
              rows.count { s.ownsDraft(it) } +
                app.db.forms().countWithPrefix(org.gratisgis.field.core.database.EditDraftKeys.prefix(s))
            } ?: 0
          }
        }.collectAsStateWithLifecycle(initialValue = 0)
        if (confirmSignOut) {
          SignOutDialog(
            unsentEdits = unsent,
            drafts = unfinishedDrafts,
            onConfirm = {
              confirmSignOut = false
              viewModel.signOut()
            },
            onCancel = { confirmSignOut = false },
          )
        }
        switchTo?.let { target ->
          SignOutDialog(
            unsentEdits = unsent,
            drafts = unfinishedDrafts,
            onConfirm = {
              switchTo = null
              viewModel.switchPortal(target)
            },
            onCancel = { switchTo = null },
          )
        }
        val leftHanded by app.settings.leftHandedFlow.collectAsStateWithLifecycle()
        val themeMode by app.settings.themeModeFlow.collectAsStateWithLifecycle()
        val keepScreenOn by app.settings.keepScreenOnFlow.collectAsStateWithLifecycle()
        val snapToFeatures by app.settings.snapToFeaturesFlow.collectAsStateWithLifecycle()
        val gpsRequiredM by app.settings.gpsRequiredMFlow.collectAsStateWithLifecycle()
        val saveToGallery by app.settings.saveToGalleryFlow.collectAsStateWithLifecycle()
        val sendMinutes by app.settings.sendMinutesFlow.collectAsStateWithLifecycle()
        val fieldPolicy by app.fieldPolicy.collectAsStateWithLifecycle()
        PushedScreen("", pop) {
          AccountScreen(
            app.offlineEnvironment,
            onSignOut = { confirmSignOut = true },
            fieldPolicy = fieldPolicy,
            aboutRow = {
              OutlinedButton(
                onClick = { backStack.add(AboutDestination) },
                modifier = Modifier.fillMaxWidth().testTag("account.about"),
              ) { Text(stringResource(R.string.about_title)) }
            },
            savedPortals = homeState.savedPortals.filter {
              org.gratisgis.field.feature.offline.SavedPortals.key(it.url) != org.gratisgis.field.feature.offline.SavedPortals.key(homeState.portalUrl)
            },
            savedNetworks = { app.networks.savedCopies().map { org.gratisgis.field.feature.offline.SavedNetwork(it.id, it.title, it.bytes) } },
            onRemoveNetwork = { app.networks.removeCopy(it) },
            onSwitchPortal = { switchTo = it },
            onForgetPortal = viewModel::forgetPortal,
            leftHanded = leftHanded,
            onLeftHandedChange = { app.settings.leftHanded = it },
            themeMode = themeMode,
            onThemeModeChange = { app.settings.themeMode = it },
            keepScreenOn = keepScreenOn,
            onKeepScreenOnChange = { app.settings.keepScreenOn = it },
            snapToFeatures = snapToFeatures,
            onSnapToFeaturesChange = { app.settings.snapToFeatures = it },
            gpsRequiredM = gpsRequiredM,
            onGpsRequiredMChange = { app.settings.gpsRequiredM = it },
            sendMinutes = sendMinutes,
            onSendMinutesChange = { app.settings.sendMinutes = it },
            saveToGallery = saveToGallery,
            // Android 9 cannot write to the shared gallery without a permission the app does not ask for: no switch there.
            // The organization can also turn gallery copies off (managed setting allow_gallery_copy): no switch then either.
            onSaveToGalleryChange = if (android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.Q && app.managedConfig().allowGalleryCopy) { { app.settings.saveToGallery = it } } else null,
          )
        }
      }
      entry<AboutDestination> { PushedScreen(stringResource(R.string.about_title), pop) { AboutScreen() } }
      entry<OutboxDestination> { PushedScreen("", pop) { OutboxScreen(app.outboxEnvironment) } }
      entry<CollectionOutboxDestination> { key -> PushedScreen("", pop) { OutboxScreen(app.outboxEnvironment, focusCollectionId = key.collectionId) } }
      entry<LocationInstrumentsDestination> { PushedScreen("", pop) { LocationInstrumentsScreen(app.instruments) } }
    },
  )
  UndoCaptureBar(app, Modifier.align(Alignment.BottomCenter))
  }
}

/** The home of the app: the Collections list, or the map of the collection opened from it. */
@Composable
private fun MainTabs(
  viewModel: HomeViewModel,
  home: HomeSurface,
  onHome: (HomeSurface) -> Unit,
  pendingText: String?,
  onPending: (String?) -> Unit,
  openDownload: Boolean,
  onDownloadHandled: () -> Unit,
  featureText: String?,
  onFeature: (String?) -> Unit,
  open: (NavKey) -> Unit,
) {
  // The map keeps the system bars clear, as the old scaffold did; the map's own header takes over in phase 2.
  val modifier = Modifier.fillMaxSize().windowInsetsPadding(WindowInsets.systemBars)
  // A collection link or QR code (#1815): open the linked collection exactly as tapping it in the list does.
  val linked by viewModel.state.collectAsStateWithLifecycle()
  LaunchedEffect(linked.linkOpen) {
    val item = linked.linkOpen ?: return@LaunchedEffect
    viewModel.consumeLinkOpen()
    viewModel.select(item)
    viewModel.openTarget(
      item,
      onMap = { onHome(HomeSurface.Map) },
      onForm = { layer -> open(FormEntryDestination(item.id, layer.dataLayerId, layer.layerKey)) },
      onPage = { open(CollectionDestination(item.id)) },
    )
  }
  when (home) {
    HomeSurface.Collections -> CollectionsScreen(
      viewModel = viewModel,
      onOpen = { item ->
        viewModel.select(item)
        // Straight in: the map (live by default) or a new survey. The page is for choosing between several forms,
        // and for a collection that can be reached neither live nor from a copy on the phone.
        viewModel.openTarget(
          item,
          onMap = { onHome(HomeSurface.Map) },
          onForm = { layer -> open(FormEntryDestination(item.id, layer.dataLayerId, layer.layerKey)) },
          onPage = { open(CollectionDestination(item.id)) },
          onTap = { open(TapDestination(item.id)) },
        )
      },
      onManage = { item ->
        viewModel.select(item)
        open(CollectionDestination(item.id))
      },
      onOpenDrafts = { item ->
        viewModel.select(item)
        open(CollectionDestination(item.id, showDrafts = true))
      },
      onOpenSubmissions = { item -> open(SubmissionsDestination(item.id)) },
      onOpenAccount = { open(AccountDestination) },
      onOpenOutbox = { open(OutboxDestination) },
      modifier = modifier,
    )
    // The map's header draws under the status bar itself; only the navigation bar is kept clear.
    HomeSurface.Map -> MapTab(viewModel, Modifier.fillMaxSize().navigationBarsPadding(), pendingText, onPending, openDownload, onDownloadHandled, featureText, onFeature, open) {
      // Nothing from this map (an open sheet) goes with the person to the next one.
      onFeature(null)
      onHome(HomeSurface.Collections)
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
  openDownload: Boolean,
  onDownloadHandled: () -> Unit,
  featureText: String?,
  onFeature: (String?) -> Unit,
  open: (NavKey) -> Unit,
  onLeave: () -> Unit,
) {
  val context = LocalContext.current
  val app = context.applicationContext as FieldApplication
  val scope = rememberCoroutineScope()
  val state by viewModel.state.collectAsStateWithLifecycle()
  val online by app.connectivity.online.collectAsStateWithLifecycle()
  val controller = remember { MapController() }
  val snapToFeatures by app.settings.snapToFeaturesFlow.collectAsStateWithLifecycle()
  LaunchedEffect(snapToFeatures) { controller.snapEnabled = snapToFeatures }
  val locate = remember { LocateRequest() }
  val captureVm: CaptureViewModel = viewModel(
    factory = viewModelFactory {
      initializer {
        CaptureViewModel(
          app.locationSource,
          FieldEnginePlacement { app.engine.await() },
          object : StreamKeepAlive {
            override fun start(): Boolean = StreamKeepAliveHost.start(app)

            override fun stop() = StreamKeepAliveHost.stop(app)
          },
          // A line or polygon being drawn survives the app being killed.
          FilePlacementCheckpoints(
            file = java.io.File(app.filesDir, "placing-checkpoint.json"),
            owner = { app.accountScope()?.let { "${it.userId}@${it.portal}" } },
          ),
          app.settings.streamSpacing,
        )
      }
    },
  )

  // A saved shape that belongs to another collection: Resume asks the map to open it.
  val openCollection by captureVm.openCollection.collectAsStateWithLifecycle()

  // An unfinished shape from an earlier run is offered once the account is known.
  LaunchedEffect(state.signedInAs) {
    if (state.signedInAs != null) captureVm.loadResumable(openFormFor = PendingPlacement.fromJson(pendingText)?.id) { id ->
      withContext(Dispatchers.IO) { app.db.drafts().get(id) != null }
    }
  }

  // The layers of the collection on screen that can take a new feature.
  var shownCollection by remember { mutableStateOf<String?>(null) }
  // The owner's GPS accuracy requirement for it, and this device's stricter one: the engine picks the stricter.
  var collectionRequiredM by remember { mutableStateOf<Double?>(null) }
  val userRequiredM by app.settings.gpsRequiredMFlow.collectAsStateWithLifecycle()
  LaunchedEffect(collectionRequiredM, userRequiredM) { captureVm.setRequirement(collectionRequiredM, userRequiredM) }
  // The owner's "confirm location after capture" for it.
  var collectionConfirmLocation by remember { mutableStateOf(false) }
  // The utility network the owner linked to it, for the Trace row in More.
  var collectionNetworkId by remember { mutableStateOf<String?>(null) }
  // The data layers ("item/layerKey") its copy holds, so a trace opens a valve's record only when its layer is here.
  var collectionLayerKeys by remember { mutableStateOf<List<String>>(emptyList()) }
  LaunchedEffect(collectionConfirmLocation) { captureVm.setConfirmLocation(collectionConfirmLocation) }
  LaunchedEffect(shownCollection, online) {
    val id = shownCollection
    var requiredM: Double? = null
    var confirmLocation = false
    var networkId: String? = null
    var layerKeys: List<String> = emptyList()
    var title: String? = null
    // The layers of this account's copy of the collection that can take a feature. A downloaded copy offers
    // Add as it is; a collection drawn live from the portal gets its schema and form fetched (no features), so
    // Add works there too, and its edits wait in the Outbox like any other. Another account's copy offers none.
    suspend fun readLayers(): List<LayerEntity> = if (id == null) emptyList() else withContext(Dispatchers.IO) {
      val account = app.accountScope()
      val row = app.db.collections().get(id)
      if (account != null && row != null && account.ownsCollection(row)) {
        // A related layer is added from its parent's details, never from + on its own.
        val all = CollectionFieldAccess.lowerAdd(app.db, id, account, app.db.layers().forCollection(id))
        layerKeys = all.map { "${it.dataLayerId}/${it.layerKey}" }
        val rows = RelatedLinks.withoutChildren(all, RelatedLinks.load(app.db, id))
        if (rows.isNotEmpty()) {
          requiredM = GpsRequirement.requiredM(row.dataJson)
          confirmLocation = ConfirmLocation.enabled(row.dataJson)
        }
        title = row.title
        networkId = CollectionNetwork.id(row.dataJson)
        rows
      } else {
        emptyList()
      }
    }
    var layers = readLayers()
    // How the map draws each layer, so a layer drawn by unique values offers a row per class.
    suspend fun paints(): Map<String, MapLayerSpec> =
      if (id == null) emptyMap() else runCatching { app.mapRepository.layerSpecs(id) }.getOrDefault(emptyMap())
    suspend fun offer(rows: List<LayerEntity>) {
      collectionRequiredM = requiredM
      collectionConfirmLocation = confirmLocation
      collectionNetworkId = networkId
      collectionLayerKeys = layerKeys
      val specs = paints()
      captureVm.setTemplates(
        rows.flatMap { l ->
          val kind = GeometryKind.from(l.geometryType)
          if (l.addable && kind != null) {
            val spec = specs["${l.dataLayerId}/${l.layerKey}"]
            CaptureTemplate.rowsFor(l.dataLayerId, l.layerKey, spec?.title ?: l.label, kind, spec?.paint)
          } else emptyList()
        },
        id,
        title,
      )
    }
    offer(layers)
    if (id != null && online) {
      // Downloaded by this account: another account's copy on a shared phone is a live collection to this one.
      val downloaded = withContext(Dispatchers.IO) {
        val account = app.accountScope()
        val row = app.db.collections().get(id)
        account != null && row != null && account.ownsCollection(row) && row.downloadedAt != null
      }
      // A live collection is made ready again each time it opens, so a changed form or field list is picked up.
      // A downloaded copy is refreshed by its own download, not here.
      if (!downloaded) {
        val ok = withContext(Dispatchers.IO) { provisionLive(app, id) }
        if (ok) {
          layers = readLayers()
          offer(layers)
        } else if (layers.isEmpty()) {
          // Always on the main thread: a toast needs a Looper, and this may resume elsewhere.
          withContext(Dispatchers.Main) {
            runCatching { Toast.makeText(context, context.getString(R.string.capture_live_unavailable), Toast.LENGTH_LONG).show() }
          }
        }
      }
    }
  }

  // A placed feature waits here until its form is submitted or left as a draft.
  val pending = remember(pendingText) { PendingPlacement.fromJson(pendingText) }
  val handsFree = rememberHandsFree()
  val pendingLayer by produceState<LayerEntity?>(null, pending?.id) {
    value = pending?.let { p ->
      withContext(Dispatchers.IO) { app.db.layers().get(p.collectionId, p.dataLayerId, p.layerKey) }
    }
  }

  // The saved copy of a finished shape is dropped once the form has written its own draft.
  LaunchedEffect(pending?.id) {
    val id = pending?.id ?: return@LaunchedEffect
    repeat(40) {
      if (withContext(Dispatchers.IO) { app.db.drafts().get(id) } != null) {
        captureVm.placementHandedOn(id)
        return@LaunchedEffect
      }
      kotlinx.coroutines.delay(250)
    }
  }

  val featureRef = remember(featureText) { FeatureRef.fromJson(featureText) }
  // The utility network trace on the map: open or not, and the height of its panel so the Add button stays above it.
  var traceOn by rememberSaveable(shownCollection) { mutableStateOf(false) }
  var traceHeight by remember { mutableStateOf(androidx.compose.ui.unit.Dp(0f)) }
  var moreOpen by remember { mutableStateOf(false) }
  var recentOpen by remember { mutableStateOf(false) }
  var scanOpen by rememberSaveable { mutableStateOf(false) }
  // The records-in-view list: open or not, and what it remembers while a record's details are over it.
  var listOpen by rememberSaveable { mutableStateOf(false) }
  val listState = remember(shownCollection) { RecordsInViewState() }
  var listCovered by remember { mutableStateOf(androidx.compose.ui.unit.Dp(0f)) }
  // The view saved by Zoom goes when the list closes, however it closes. It stays while Details covers the list.
  LaunchedEffect(listOpen) { if (!listOpen) listState.previous = null }
  // The download-this-area sheet (data and basemap in one step) and the height it covers.
  var downloadOpen by rememberSaveable { mutableStateOf(false) }
  var downloadCovered by remember { mutableStateOf(androidx.compose.ui.unit.Dp(0f)) }
  // A code scanned for an asset that was not found, waiting for the new feature it started to be placed.
  var scanForNew by remember { mutableStateOf<String?>(null) }
  if (moreOpen) {
    MapMoreSheet(
      onDismiss = { moreOpen = false },
      // The collection shown on the map, which the title menu can change; the list's pick is only the first guess.
      onCollectionPage = { (shownCollection ?: state.selected?.id)?.let { open(CollectionDestination(it)) } },
      onOutbox = { open(OutboxDestination) },
      onLocation = { open(LocationInstrumentsDestination) },
      onRecent = { recentOpen = true },
      onScan = { scanOpen = true },
      onTrace = if (collectionNetworkId != null) ({ traceOn = true }) else null,
      onDownloadArea = if (shownCollection != null) ({ listOpen = false; downloadOpen = true }) else null,
      onOfflineAreas = (shownCollection ?: state.selected?.id)?.let { id -> { open(OfflineAreasDestination(id)) } },
      onVoicePoints = if (shownCollection != null && !handsFree.on && org.gratisgis.field.feature.forms.voice.VoiceSupport.available(context)) {
        {
          val points = captureVm.state.value.templates.filter { it.kind == GeometryKind.Point }
          when {
            points.isEmpty() -> { handsFree.problemIsStop = false; handsFree.problem = org.gratisgis.field.ui.voice.VoiceProblem.NoPointLayer }
            points.size == 1 -> handsFree.begin(points.first())
            else -> {
              handsFree.awaitingPick = true
              captureVm.cancel()
              captureVm.start()
            }
          }
        }
      } else null,
    )
  }
  // Asked for by the collection page or Offline areas: the sheet opens once the map has a collection, then the ask is spent.
  LaunchedEffect(openDownload, shownCollection) {
    if (openDownload && shownCollection != null) {
      listOpen = false
      downloadOpen = true
      onDownloadHandled()
    }
  }
  if (recentOpen) {
    val collection = shownCollection ?: state.selected?.id
    RecentSheet(
      app = app,
      collectionId = collection,
      onDismiss = { recentOpen = false },
      onPick = { row ->
        if (row.lat != null && row.lon != null) controller.centerOn(LatLon(row.lat, row.lon), controller.focusZoom(18.0))
        // A deleted feature is gone; the map only shows where it was.
        if (collection != null && row.op != "delete" && featureRef == null) {
          onFeature(FeatureRef(collection, row.dataLayerId, row.layerKey, row.globalId).toJson())
        }
      },
    )
  }

  // Back from the bare map goes to the list; with a form, a feature or a placement open, Back belongs to those.
  val captureState by captureVm.state.collectAsStateWithLifecycle()
  // The same condition shows the map's back arrow: during a Move, a placement or with a sheet open it is hidden.
  val bareMap = pending == null && featureRef == null && captureState.phase == CapturePhase.Idle
  // The list shows over the bare map; a feature's details, a form or a placement take the screen, and it comes back after.
  val listVisible = listOpen && bareMap && shownCollection != null
  // A scanned code only waits for the placement it started: if that is cancelled it is let go.
  LaunchedEffect(captureState.phase, pending) {
    if (scanForNew != null && captureState.phase == CapturePhase.Idle && pending == null) {
      kotlinx.coroutines.delay(1500)
      scanForNew = null
    }
  }
  BackHandler(enabled = bareMap) { onLeave() }
  BackHandler(enabled = listVisible) { listOpen = false }
  BackHandler(enabled = downloadOpen) { downloadOpen = false }

  // Each layer's field list (a bound form's questions first), so a tap list can name features by their answers.
  val hitFields by produceState(emptyMap<String, String?>(), shownCollection) {
    val id = shownCollection ?: return@produceState
    value = withContext(kotlinx.coroutines.Dispatchers.IO) {
      val specs = runCatching { app.mapRepository.layerSpecs(id) }.getOrDefault(emptyMap())
      specs.values.associate { spec ->
        val row = runCatching { app.db.layers().get(id, spec.dataLayerId, spec.layerKey) }.getOrNull()
        val schema = row?.boundFormItemId?.let { f -> runCatching { app.db.forms().get(f)?.schemaJson }.getOrNull() }
        "${spec.dataLayerId}/${spec.layerKey}" to (RecordsInView.formFields(schema) ?: row?.fieldsJson)
      }
    }
  }

  // A draft picked on the collection page: the map shows its place (centred, shape drawn) and its answers, with
  // Continue or Discard, as the iOS map does.
  val previewId by org.gratisgis.field.ui.draftpreview.DraftPreviewRequest.id.collectAsStateWithLifecycle()
  val preview by produceState<org.gratisgis.field.ui.draftpreview.DraftPreviewModel?>(null, previewId) {
    value = previewId?.let { org.gratisgis.field.ui.draftpreview.DraftPreviews.load(app, it) }
  }
  var previewCovered by remember { mutableStateOf(androidx.compose.ui.unit.Dp(0f)) }
  var discardAsk by remember { mutableStateOf<Pair<DraftEntity, Int>?>(null) }
  // A draft whose collection was taken off the phone: its form cannot open until the collection is downloaded again.
  var draftNeedsDownload by remember { mutableStateOf<DraftEntity?>(null) }
  var draftLayerGone by remember { mutableStateOf(false) }
  // This collection's drafts, for the drafts button in the header: re-read when a form closes or a preview does.
  var draftsOpen by remember { mutableStateOf(false) }
  var mapDrafts by remember { mutableStateOf<List<org.gratisgis.field.ui.draftpreview.DraftPreviewModel>>(emptyList()) }
  // Not a produceState: its value would reset to empty each time a key changes, which would flicker the button
  // and close the sheet as it opens.
  LaunchedEffect(shownCollection, pending?.id, previewId, captureState.phase, draftsOpen, discardAsk) {
    val id = shownCollection
    mapDrafts = if (id == null) emptyList() else withContext(Dispatchers.IO) {
      val account = app.accountScope()
      app.db.drafts().forCollection(id)
        .filter { account != null && account.ownsDraft(it) }
        .sortedByDescending { it.updatedAt }
        .mapNotNull { org.gratisgis.field.ui.draftpreview.DraftPreviews.load(app, it.id) }
    }
  }
  val previewShown = preview != null && pending == null && featureRef == null && captureState.phase == CapturePhase.Idle
  val closePreview = {
    org.gratisgis.field.ui.draftpreview.DraftPreviewRequest.id.value = null
    discardAsk = null
  }
  BackHandler(enabled = previewShown) { closePreview() }
  val framedFor by controller.framedFor.collectAsStateWithLifecycle()
  val previewDensity = androidx.compose.ui.platform.LocalDensity.current
  // The shape is drawn on the map and the map keeps the draft in the part the sheet leaves free.
  LaunchedEffect(previewShown, preview?.draft?.id, framedFor) {
    val m = preview
    if (!previewShown || m == null || framedFor != m.draft.collectionId) return@LaunchedEffect
    m.sketchJson?.let { controller.setSketch(it) }
    // The sheet reports its height as it settles; the map is moved once that is known.
    kotlinx.coroutines.delay(350)
    m.box?.let { controller.fitBounds(it, with(previewDensity) { previewCovered.roundToPx() }) }
  }
  LaunchedEffect(previewCovered) { if (previewShown) controller.setBottomPadding(with(previewDensity) { previewCovered.roundToPx() }) }
  DisposableEffect(previewShown) {
    onDispose {
      if (previewShown) {
        controller.clearSketch()
        controller.setBottomPadding(0)
        previewCovered = androidx.compose.ui.unit.Dp(0f)
      }
    }
  }
  val leftHanded by app.settings.leftHandedFlow.collectAsStateWithLifecycle()
  // The height of the placement or Move panel at the bottom, so Locate and Layers stay above it.
  var panelHeight by remember { mutableStateOf(androidx.compose.ui.unit.Dp(0f)) }
  // The form sheet's own height, kept apart so one closing never wipes the other's report.
  var sheetCovered by remember { mutableStateOf(androidx.compose.ui.unit.Dp(0f)) }
  val shownDownloadJob = app.offlineJobs.jobs.collectAsStateWithLifecycle().value.let { m -> shownCollection?.let { m[it] } }
  // Moves only when a download of the shown collection ends well. A start, a failure or a dismissed card must not
  // re-read the portal's list: a failed fetch would drop the collection and move the map under a drawing.
  var downloadFinished by remember { mutableStateOf(0L) }
  LaunchedEffect(shownDownloadJob) { shownDownloadJob?.finishedSerial()?.let { downloadFinished = it + 1 } }
  CompositionLocalProvider(LocalHandedness provides Handedness.of(leftHanded)) {
  Box(modifier.fillMaxSize()) {
    MapScreen(
      repository = app.mapRepository,
      online = online,
      preferredCollectionId = state.selected?.id,
      requestedCollectionId = openCollection,
      controller = controller,
      // A tap on a feature opens its details, unless a form or another feature is already open.
      onIdentify = { hit ->
        val collection = shownCollection
        if (collection != null && pending == null && (featureRef == null || featureRef.mode == FeatureMode.Details) && captureVm.state.value.phase == CapturePhase.Idle) {
          onFeature(FeatureRef(collection, hit.dataLayerId, hit.layerKey, hit.globalId, swatch = hit.swatch).toJson())
        }
      },
      onNavigateHit = { hit ->
        val collection = shownCollection
        if (collection != null && pending == null && (featureRef == null || featureRef.mode == FeatureMode.Details) && captureVm.state.value.phase == CapturePhase.Idle) {
          onFeature(FeatureRef(collection, hit.dataLayerId, hit.layerKey, hit.globalId, mode = FeatureMode.Navigate, swatch = hit.swatch).toJson())
        }
      },
      // Several features under one tap are named like the rows of the records-in-view list.
      describeHit = { hit ->
        val props = hit.properties
        val fields = hitFields["${hit.dataLayerId}/${hit.layerKey}"]
        if (props == null) hit else {
          val title = org.gratisgis.field.feature.sync.RelatedRows.title(props, fields)
          hit.copy(label = title ?: hit.label, extras = RecordsInView.extrasOf(props, fields, title ?: hit.layerTitle.orEmpty()))
        }
      },
      onLocate = locate::trigger,
      onCollectionChanged = { shownCollection = it },
      onOpenCollection = { id -> open(CollectionDestination(id)) },
      onBack = if (bareMap) onLeave else null,
      offlineInActions = true,
      downloadSignal = downloadFinished,
      collectionSwitchLocked = pending != null || captureState.phase != CapturePhase.Idle || featureRef?.mode == FeatureMode.Move,
      headerActions = { compact ->
        MapHeaderChips(app, online, compact, open = { open(OutboxDestination) })
        if (mapDrafts.isNotEmpty() && pending == null) {
          val draftsLabel = stringResource(R.string.collection_drafts_title)
          org.gratisgis.field.core.design.StatusChip(
            label = mapDrafts.size.toString(),
            tone = org.gratisgis.field.core.design.FieldTone.Neutral,
            icon = org.gratisgis.field.core.design.FieldIcons.clipboardList,
            modifier = Modifier.testTag("map.drafts"),
            description = draftsLabel,
            onClick = { draftsOpen = true },
          )
        }
      },
      onMore = { moreOpen = true },
      onDownloadArea = if (shownCollection != null) ({ listOpen = false; downloadOpen = true }) else null,
      onOfflineAreas = shownCollection?.let { id -> { open(OfflineAreasDestination(id)) } },
      hideZoomButtons = featureRef?.mode == FeatureMode.Navigate,
      onList = { listOpen = !listOpen },
      listOpen = listVisible,
      onTrace = if (collectionNetworkId != null) ({ traceOn = !traceOn }) else null,
      traceOn = traceOn && collectionNetworkId != null,
      addLift = if (traceOn && collectionNetworkId != null) traceHeight else androidx.compose.ui.unit.Dp(0f),
      bottomObstruction = maxOf(panelHeight, sheetCovered, listCovered, downloadCovered, previewCovered),
      modifier = Modifier.fillMaxSize(),
    )
    CaptureOverlay(
      viewModel = captureVm,
      location = app.locationSource,
      controller = controller,
      locateRequest = locate,
      onPlaced = { placed ->
        handsFree.pointHandedToForm()
        shownCollection?.let { onPending(PendingPlacement.of(placed, it).copy(scanned = scanForNew).toJson()) }
        scanForNew = null
      },
      onOpenLocation = { open(LocationInstrumentsDestination) },
      showAdd = featureRef == null && !listVisible && !downloadOpen && !previewShown,
      addLift = if (traceOn && collectionNetworkId != null) traceHeight else androidx.compose.ui.unit.Dp(0f),
      onPanelHeightChange = { panelHeight = it },
    )

    // The utility network trace, across the bottom of this map: search, edit and capture stay on the map above it.
    val traceNetwork = collectionNetworkId
    val traceCollection = shownCollection
    if (traceOn && traceNetwork != null) {
      val traceDensity = androidx.compose.ui.platform.LocalDensity.current
      org.gratisgis.field.ui.network.MapTracePanel(
        app = app,
        networkId = traceNetwork,
        controller = controller,
        onClose = { traceOn = false },
        // Out of the way (but not closed, so the answer stays) while something else owns the bottom of the map.
        hidden = captureState.phase != CapturePhase.Idle || listVisible || downloadOpen || previewShown || featureRef?.mode == FeatureMode.Move,
        // A valve's record opens over this same map, so an inspection or exercising note can be added there.
        record = traceCollection?.let { cid ->
          org.gratisgis.field.ui.network.RecordLink(collectionLayerKeys.toSet()) { dataLayerId, layerKey, globalId ->
            onFeature(FeatureRef(cid, dataLayerId, layerKey, globalId).toJson())
          }
        },
        modifier = Modifier.align(Alignment.BottomCenter).onSizeChanged { traceHeight = with(traceDensity) { it.height.toDp() } },
      )
    }

    HandsFreeSession(handsFree, captureVm, formOpen = pending != null)
    HandsFreeProblemDialog(handsFree)
    // A low battery says so, with a way to send what is waiting while there is still charge.
    val battery by rememberBattery()
    val queueRows by remember(app) { app.outboxEnvironment.observeRows() }.collectAsStateWithLifecycle(initialValue = emptyList())
    val unsent = OutboxModel.summary(queueRows).let { it.waiting + it.sending }

    // While a form is up its own strip is the one status, so the map's bar is not shown twice.
    HandsFreeBar(
      handsFree,
      hidden = pending != null,
      modifier = Modifier.align(Alignment.TopStart).padding(top = headerBottom() + Spacing.s8 + Spacing.touchTarget + Spacing.s8, start = Spacing.s12, end = Spacing.s12),
    )

    battery?.takeIf { it.level != BatteryLevel.Fine }?.let { reading ->
      BatteryNotice(
        reading = reading,
        waiting = if (online) unsent else 0,
        onOutbox = { open(OutboxDestination) },
        // Under the GPS pill, and clear of the zoom column on the right.
        modifier = Modifier.align(Alignment.TopStart).padding(top = headerBottom() + Spacing.s8 + Spacing.touchTarget + Spacing.s8, start = Spacing.s12, end = 72.dp),
      )
    }

    if (scanOpen) {
      ScanToFind(
        app = app,
        collectionId = shownCollection ?: state.selected?.id,
        onOpen = { hit ->
          if (hit.lat != null && hit.lon != null) controller.centerOn(LatLon(hit.lat, hit.lon), controller.focusZoom(18.0))
          val collection = shownCollection ?: state.selected?.id
          if (collection != null && pending == null) onFeature(FeatureRef(collection, hit.dataLayerId, hit.layerKey, hit.globalId).toJson())
        },
        onAddNew = { code ->
          scanForNew = code
          captureVm.start()
        },
        onClose = { scanOpen = false },
      )
    }

    if (listVisible) {
      val density = androidx.compose.ui.platform.LocalDensity.current
      // The map keeps its middle in the part the list leaves free, as it does for the form sheet.
      LaunchedEffect(listCovered) { controller.setBottomPadding(with(density) { listCovered.roundToPx() }) }
      DisposableEffect(Unit) {
        onDispose {
          controller.setBottomPadding(0)
          listCovered = androidx.compose.ui.unit.Dp(0f)
        }
      }
      shownCollection?.let { collection ->
        RecordsInViewSheet(
          app = app,
          collectionId = collection,
          controller = controller,
          state = listState,
          onOpen = { ref -> onFeature(ref.toJson()) },
          onClose = { listOpen = false },
          onCoveredHeightChange = { listCovered = it },
        )
      }
    }

    if (downloadOpen) {
      val density = androidx.compose.ui.platform.LocalDensity.current
      val collectionItem = state.collections.firstOrNull { it.id == shownCollection }
      if (collectionItem == null) {
        LaunchedEffect(shownCollection) { downloadOpen = false }
      } else {
        // The map keeps its middle in the part the sheet leaves free, as it does for the list.
        LaunchedEffect(downloadCovered) { controller.setBottomPadding(with(density) { downloadCovered.roundToPx() }) }
        DisposableEffect(Unit) {
          onDispose {
            controller.setBottomPadding(0)
            downloadCovered = androidx.compose.ui.unit.Dp(0f)
          }
        }
        DownloadAreaSheet(
          app = app,
          collection = collectionItem,
          controller = controller,
          onClose = { downloadOpen = false },
          onCoveredHeightChange = { downloadCovered = it },
        )
      }
    }

    draftNeedsDownload?.let {
      DraftNeedsDownloadDialog(
        online = online,
        layerGone = draftLayerGone,
        onDownload = { draftNeedsDownload = null; downloadOpen = true },
        onDismiss = { draftNeedsDownload = null },
      )
    }

    if (previewShown) {
      preview?.let { m ->
        org.gratisgis.field.ui.draftpreview.DraftPreviewSheet(
          model = m,
          onContinue = {
            val placement = PendingPlacement.fromDraft(m.draft)
            closePreview()
            scope.launch {
              val reach = draftReach(app, m.draft)
              if (reach == DraftReach.Here) { if (placement != null) onPending(placement.toJson()) }
              else { draftLayerGone = reach == DraftReach.LayerGone; draftNeedsDownload = m.draft }
            }
          },
          onDiscard = {
            scope.launch { discardAsk = m.draft to org.gratisgis.field.ui.draftpreview.DraftPreviews.photoCount(app, m.draft) }
          },
          onClose = { closePreview() },
          onCoveredHeightChange = { previewCovered = it },
        )
      }
    }
    // The drafts sheet has nothing left to show once the last draft is gone.
    LaunchedEffect(mapDrafts.isEmpty(), draftsOpen) { if (draftsOpen && mapDrafts.isEmpty()) draftsOpen = false }
    if (draftsOpen) {
      org.gratisgis.field.ui.draftpreview.DraftsSheet(
        drafts = mapDrafts,
        onOpen = { m ->
          draftsOpen = false
          val tableKey = m.draft.dataLayerId?.let { dl -> m.draft.layerKey?.let { lk -> dl to lk } }
          if (m.draft.geometryJson == null && tableKey != null) {
            // A record on a table has no place: its form opens full screen, not over the map.
            scope.launch {
              val reach = draftReach(app, m.draft)
              if (reach == DraftReach.Here) open(FormEntryDestination(m.draft.collectionId, tableKey.first, tableKey.second, m.draft.id))
              else { draftLayerGone = reach == DraftReach.LayerGone; draftNeedsDownload = m.draft }
            }
          } else {
            org.gratisgis.field.ui.draftpreview.DraftPreviewRequest.id.value = m.draft.id
          }
        },
        onDiscard = { m ->
          scope.launch { discardAsk = m.draft to org.gratisgis.field.ui.draftpreview.DraftPreviews.photoCount(app, m.draft) }
        },
        onDismiss = { draftsOpen = false },
      )
    }
    discardAsk?.let { (draft, photos) ->
      DiscardDraftDialog(
        photoCount = photos,
        onConfirm = {
          scope.launch {
            org.gratisgis.field.ui.draftpreview.DraftPreviews.discard(app, draft)
            closePreview()
          }
        },
        onCancel = { discardAsk = null },
      )
    }

    if (featureRef != null && pending == null) {
      FeatureHost(
        ref = featureRef,
        controller = controller,
        onChange = { next -> onFeature(next?.toJson()) },
        onTakePhoto = { target -> open(CameraDestination.from(target)) },
        onPanelHeightChange = { panelHeight = it },
        onAddRelated = { open(it) },
        onPlaceRelated = { onPending(it.toJson()) },
      )
    }

    val layer = pendingLayer
    if (pending != null && layer != null) {
      val close = {
        PendingPlacement.release(pending.id)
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
              parent = pending.parentId?.let { RelatedParent(it, pending.parentTitle.orEmpty()) },
              scannedCode = pending.scanned,
              classPreset = pending.preset,
              resumeDraft = pending.resuming,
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
      // The form sits in a half-height sheet over the live map, as in the web field app: the pin stays
      // visible above it, the map can still be panned, and the placed feature is drawn where it is.
      // In a hands-free session the form opens tall: every question is in view while values are spoken.
      var sheetSnap by rememberSaveable(pending.openId) { mutableStateOf(if (handsFree.on) SheetSnap.Full else SheetSnap.Half) }
      val placedGeometry by formVm.placed.collectAsStateWithLifecycle()
      val placedKind = (placedGeometry as? kotlinx.serialization.json.JsonObject)?.get("type")?.let { (it as? kotlinx.serialization.json.JsonPrimitive)?.content }
      val isPoint = placedKind == "Point"
      val canUndoPlace by formVm.canUndoPlace.collectAsStateWithLifecycle()
      LaunchedEffect(placedGeometry) { Geometries.sketchOf(placedGeometry)?.let(controller::setSketch) ?: controller.clearSketch() }
      // Bring the map to the record once when the form opens (a resumed draft, or a point placed from
      // the fix), so the pin and "Update point" refer to the place the record is.
      // Kept across the camera screen, so taking a photo does not jump the map back.
      var framed by rememberSaveable(pending.openId) { mutableStateOf(false) }
      LaunchedEffect(placedGeometry) {
        val v = Geometries.verticesOf(placedGeometry)
        if (!framed && v.isNotEmpty()) {
          // Wait for the map to be up and framed on its collection, or this move is lost or overridden.
          controller.framedFor.first { it == pending.collectionId }
          framed = true
          val mid = LatLon((v.minOf { it.lat } + v.maxOf { it.lat }) / 2, (v.minOf { it.lon } + v.maxOf { it.lon }) / 2)
          controller.centerOn(mid, controller.focusZoom(17.0))
        }
      }
      val density = androidx.compose.ui.platform.LocalDensity.current
      LaunchedEffect(sheetCovered) { controller.setBottomPadding(with(density) { sheetCovered.roundToPx() }) }
      DisposableEffect(Unit) {
        onDispose {
          controller.clearSketch()
          controller.setBottomPadding(0)
        }
      }
      if (isPoint) {
        // The pin sits in the middle of the part of the map the sheet leaves free.
        val snap by controller.snap.collectAsStateWithLifecycle()
        DisposableEffect(controller) {
          controller.tapToPlace = true
          onDispose { controller.tapToPlace = false }
        }
        Reticle(Modifier.align(Alignment.Center).offset(y = -(sheetCovered / 2)), snapped = snap != null)
      }
      AccuracyWarningDialog(formVm)
  ParentChoiceHost(formVm)
      val gps by app.locationSource.state.collectAsStateWithLifecycle()
      val freshFix = gps.fix?.takeIf { gps.permissionGranted && !GpsBanners.isStale(it, app.locationSource.nowElapsedMs()) }
      FieldSheet(
        snap = sheetSnap,
        onSnapChange = { sheetSnap = it },
        handleDescription = stringResource(R.string.form_sheet_handle),
        // Tall, but the top of the map and its header stay reachable, and the handle still brings it down to half.
        fullFraction = if (handsFree.on) 0.85f else 0.95f,
        stateDescription = stringResource(if (sheetSnap == SheetSnap.Half) R.string.form_sheet_half else R.string.form_sheet_full),
        onCoveredHeightChange = { sheetCovered = it },
        handleTag = "form.sheet.handle",
      ) {
        FormCaptureScreen(
          formVm,
          onBack = { formVm.leave { close() } },
          onSubmitted = {
            // Counted here so a point saved by the button counts too, not only one saved by voice.
            if (handsFree.on) handsFree.mic.markSaved()
            close()
          },
          onTakePhoto = { target -> open(CameraDestination.from(target)) },
          onDiscard = askDiscard,
          embedded = true,
          voiceSession = handsFree.mic.takeIf { handsFree.on },
          onNextPoint = if (handsFree.on) ({ handsFree.requestNext() }) else null,
          locationBar = {
            FormLocationBar(
              vertices = Geometries.verticesOf(placedGeometry),
              isPoint = isPoint,
              size = placedKindOf(placedKind)?.let { Measure.describe(it, Geometries.verticesOf(placedGeometry)) },
              onUndo = if (canUndoPlace) formVm::undoPlace else null,
              fixAccuracyM = freshFix?.accuracyM,
              canUseLocation = freshFix != null,
              onUpdatePoint = {
                controller.snapped(controller.cameraCenter.value)?.let { c ->
                  Geometries.toGeoJson(GeometryKind.Point, listOf(c))?.let { formVm.placeAt(it, null) }
                }
              },
              onUseMyLocation = {
                freshFix?.let { f -> Geometries.toGeoJson(GeometryKind.Point, listOf(LatLon(f.lat, f.lon)))?.let { formVm.useMyLocation(it, f) } }
              },
            )
          },
          modifier = Modifier.weight(1f).testTag("capture.form"),
        )
      }
    }
  }
  }
}

/**
 * A pushed screen under a header with a back arrow. A null [title] is for
 * the camera, which is a dark full-screen surface with its own controls;
 * an empty one is for screens that still draw their own title. [header] false
 * leaves the bar out for a screen that draws its own Back (the form entry).
 */
@Composable
private fun PushedScreen(title: String?, onBack: () -> Unit, header: Boolean = true, content: @Composable () -> Unit) {
  if (title == null) {
    // The untitled screen is the camera: black behind the system bars too, with light icons on them,
    // and the phone's own bar style restored when it closes.
    val view = LocalView.current
    DisposableEffect(view) {
      val window = (view.context as? android.app.Activity)?.window
      val controller = window?.let { WindowCompat.getInsetsController(it, view) }
      val lightStatus = controller?.isAppearanceLightStatusBars
      val lightNav = controller?.isAppearanceLightNavigationBars
      controller?.isAppearanceLightStatusBars = false
      controller?.isAppearanceLightNavigationBars = false
      onDispose {
        if (lightStatus != null) controller.isAppearanceLightStatusBars = lightStatus
        if (lightNav != null) controller.isAppearanceLightNavigationBars = lightNav
      }
    }
    Box(Modifier.fillMaxSize().background(Color.Black).safeDrawingPadding()) { content() }
    return
  }
  if (!header) {
    // For a screen that draws its own header and handles the insets itself.
    Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) { content() }
    return
  }
  Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background)) {
    FieldHeader(
      title = title,
      onBack = onBack,
      backDescription = stringResource(Design.string.nav_back),
      backTestTag = "nav.back",
    )
    Box(Modifier.weight(1f).fillMaxWidth().navigationBarsPadding().imePadding()) { content() }
  }
}

/**
 * A form-first collection's form on a screen of its own (design 1f without the map). A table has no place; a point
 * layer is placed by the form's Location question. Backing out keeps it as a draft, discarding asks first, and the camera and the
 * photo library work as they do over the map.
 */
@Composable
private fun FormEntry(app: FieldApplication, key: FormEntryDestination, layer: LayerEntity, pop: () -> Unit, open: (NavKey) -> Unit) {
  val scope = rememberCoroutineScope()
  // A new record's id is kept in saved state, so after the app was killed the form comes back on the draft it had written.
  val newRecordId = androidx.compose.runtime.saveable.rememberSaveable(key) { java.util.UUID.randomUUID().toString() }
  val formVm: FormCaptureViewModel = viewModel(
    key = "form-entry:${key.collectionId}:${key.dataLayerId}:${key.layerKey}:${key.draftId}:${key.parentId}",
    factory = viewModelFactory {
      initializer {
        FormCaptureViewModel(
          app,
          collectionId = key.collectionId,
          formId = layer.boundFormItemId,
          layer = layer,
          existingDraftId = key.draftId ?: newRecordId,
          geometry = null,
          parent = key.parentId?.let { RelatedParent(it, key.parentTitle.orEmpty()) },
          resumeDraft = key.draftId != null,
        )
      }
    },
  )
  BackHandler { formVm.leave { pop() } }
  AccuracyWarningDialog(formVm)
  ParentChoiceHost(formVm)
  var confirmDiscard by remember { mutableStateOf(false) }
  var photosToLose by remember { mutableStateOf(0) }
  if (confirmDiscard) {
    DiscardDraftDialog(
      photoCount = photosToLose,
      onConfirm = {
        confirmDiscard = false
        formVm.discard { pop() }
      },
      onCancel = { confirmDiscard = false },
    )
  }
  FormCaptureScreen(
    formVm,
    onBack = { formVm.leave { pop() } },
    onSubmitted = pop,
    onTakePhoto = { target -> open(CameraDestination.from(target)) },
    onDiscard = {
      scope.launch {
        photosToLose = formVm.photoCount()
        confirmDiscard = true
      }
    },
    modifier = Modifier.testTag("form_entry.form"),
  )
}

/** The question a placed record raises when its location does not decide its parent (see [ParentChoiceDialog]). */
@Composable
private fun ParentChoiceHost(formVm: FormCaptureViewModel) {
  val ask = formVm.state.collectAsStateWithLifecycle().value.parentChoice ?: return
  ParentChoiceDialog(
    parentName = ask.parentName.ifEmpty { stringResource(org.gratisgis.field.R.string.parent_choice_default_name) },
    choice = ask.choice,
    currentLabel = null,
    onPick = { formVm.chooseParent(it) },
    onKeepCurrent = { formVm.chooseParent(null) },
    onCancel = { formVm.chooseParent(null) },
  )
}

/** "Use my location" took a fix looser than the collection's requirement: wait for a better one, or capture anyway (flagged). */
@Composable
private fun AccuracyWarningDialog(formVm: FormCaptureViewModel) {
  val accuracyWarning by formVm.accuracyWarning.collectAsStateWithLifecycle()
  accuracyWarning?.let { w ->
    androidx.compose.material3.AlertDialog(
      onDismissRequest = formVm::waitForBetterFix,
      title = { androidx.compose.material3.Text(stringResource(CaptureR.string.capture_accuracy_title)) },
      text = {
        androidx.compose.material3.Text(
          stringResource(
            CaptureR.string.capture_accuracy_body,
            w.fix.accuracyM?.let { org.gratisgis.field.feature.capture.formatMetres(it) } ?: "?",
            org.gratisgis.field.feature.capture.formatMetres(w.requiredM),
          ),
        )
      },
      confirmButton = {
        androidx.compose.material3.TextButton(onClick = formVm::waitForBetterFix, modifier = Modifier.testTag("form.accuracy.wait")) {
          androidx.compose.material3.Text(stringResource(CaptureR.string.capture_accuracy_wait))
        }
      },
      dismissButton = {
        androidx.compose.material3.TextButton(onClick = formVm::captureAnyway, modifier = Modifier.testTag("form.accuracy.anyway")) {
          androidx.compose.material3.Text(stringResource(CaptureR.string.capture_accuracy_anyway))
        }
      },
      modifier = Modifier.testTag("form.accuracy"),
    )
  }
}

/** The capture kind of a GeoJSON geometry type name, or null for any other. */
private fun placedKindOf(type: String?): GeometryKind? = when (type) {
  "Point" -> GeometryKind.Point
  "LineString" -> GeometryKind.Line
  "Polygon" -> GeometryKind.Polygon
  else -> null
}

/**
 * Fetch the schema, bound form and pick lists of a collection that is drawn live from the portal, so features
 * can be added to it without downloading it. No features or basemap are taken. True when the layers are ready;
 * false when the portal or the collection could not be read (the cached copy, if any, stays as it was).
 */
private suspend fun provisionLive(app: FieldApplication, collectionId: String): Boolean = try {
  val account = app.accountScope()
  val client = app.portal
  val downloader = app.offlineEnvironment.downloader()
  if (account == null || client == null || downloader == null) {
    // Which one was missing, so a collection that will not open live can be told apart in the log.
    android.util.Log.w(
      "ProvisionLive",
      "not ready: account=${account != null} portal=${client != null} downloader=${downloader != null}",
    )
    false
  } else {
    downloader.provision(client.getItem(collectionId), account)
    true
  }
} catch (e: kotlinx.coroutines.CancellationException) {
  throw e
} catch (e: Throwable) {
  // The diagnostics file people share carries this log, and an error body can hold a piece of the item (its title or
  // owner): a portal error is logged by its status and code, anything else by its class name only.
  val why = when (e) {
    is org.gratisgis.field.core.network.PortalError.Auth -> "PortalError status=${e.status} code=${e.code ?: "-"}"
    is org.gratisgis.field.core.network.PortalError.Conflict -> "PortalError status=${e.status} code=${e.code ?: "-"}"
    is org.gratisgis.field.core.network.PortalError -> "PortalError status=${e.status}"
    else -> e::class.java.simpleName
  }
  android.util.Log.w("ProvisionLive", "failed: $why")
  false
}

private enum class DraftReach { Here, NeedsDownload, LayerGone }

/**
 * Whether the layer a draft was started on is on this phone. It is not once its collection is removed from the device
 * (download it again); with other layers of the collection stored it is a layer the owner removed (downloading will not help).
 */
private suspend fun draftReach(app: FieldApplication, draft: DraftEntity): DraftReach {
  val dataLayerId = draft.dataLayerId ?: return DraftReach.Here
  val layerKey = draft.layerKey ?: return DraftReach.Here
  return withContext(Dispatchers.IO) {
    when {
      app.db.layers().get(draft.collectionId, dataLayerId, layerKey) != null -> DraftReach.Here
      app.db.layers().forCollection(draft.collectionId).isEmpty() -> DraftReach.NeedsDownload
      else -> DraftReach.LayerGone
    }
  }
}
