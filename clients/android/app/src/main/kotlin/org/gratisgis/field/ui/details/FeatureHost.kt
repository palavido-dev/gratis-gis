// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.details

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.statusBarsPadding
import org.gratisgis.field.core.design.headerBottom
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.produceState
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import androidx.lifecycle.viewmodel.initializer
import androidx.lifecycle.viewmodel.viewModelFactory
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonObject
import org.gratisgis.field.FieldApplication
import org.gratisgis.field.R
import org.gratisgis.field.feature.camera.PhotoTarget
import org.gratisgis.field.feature.capture.FieldEnginePlacement
import org.gratisgis.field.feature.capture.GeometryEditOverlay
import org.gratisgis.field.feature.capture.GeometryEditViewModel
import org.gratisgis.field.feature.capture.NavigateOverlay
import org.gratisgis.field.feature.capture.VertexEdit
import org.gratisgis.field.feature.forms.R as FormsR
import org.gratisgis.field.feature.forms.ui.FormCallbacks
import org.gratisgis.field.feature.forms.ui.FormScreenContent
import org.gratisgis.field.feature.map.LatLon
import org.gratisgis.field.feature.map.MapController

/**
 * What the Map tab shows for the feature the person tapped, in the mode
 * [ref] says: its details sheet (design `1h`), the form to edit it, or
 * the overlay that moves one of its vertices. [onChange] switches mode
 * (or closes, with null). The map stays underneath.
 */
@Composable
fun FeatureHost(
  ref: FeatureRef,
  controller: MapController,
  onChange: (FeatureRef?) -> Unit,
  onTakePhoto: (PhotoTarget) -> Unit,
  modifier: Modifier = Modifier,
  onPanelHeightChange: (androidx.compose.ui.unit.Dp) -> Unit = {},
  /** Open the form for a new related record of [ref]'s feature (a table's form is a screen of its own). */
  onAddRelated: (org.gratisgis.field.ui.FormEntryDestination) -> Unit = {},
  /** Place a new related point on the map with its form open, as a feature placed with + is. */
  onPlaceRelated: (org.gratisgis.field.ui.capture.PendingPlacement) -> Unit = {},
) {
  val app = LocalContext.current.applicationContext as FieldApplication
  val refreshMap = { controller.refreshLayer(ref.dataLayerId, ref.layerKey) }
  Box(modifier.fillMaxSize()) {
    when (ref.mode) {
      FeatureMode.Details -> {
        val vm: FeatureDetailsViewModel = viewModel(
          key = "feature-details:${ref.openId}",
          factory = viewModelFactory { initializer { FeatureDetailsViewModel(app, ref) } },
        )
        val st by vm.state.collectAsStateWithLifecycle()
        // A related record opened from its parent goes back to the parent's details.
        val parent = remember(ref.openId) { ref.parentRef() }
        BackHandler { onChange(parent) }
        // The tapped feature is picked out on the map while its sheet is open.
        LaunchedEffect(st.loading) {
          val shape = VertexEdit.of(vm.geometry)
          if (shape != null) controller.setSketch(org.gratisgis.field.feature.map.MapSketch.editing(shape.kind, shape.vertices, null))
        }
        DisposableEffect(ref.openId) { onDispose { controller.clearSketch() } }
        var covered by remember { mutableStateOf(0.dp) }
        val density = androidx.compose.ui.platform.LocalDensity.current
        FeatureDetailsSheet(
          viewModel = vm,
          swatch = ref.swatch,
          onZoom = {
            // The same framing as Zoom in the "What is here" list: a point centred, a line or area fitted, above the sheet.
            val geometry = vm.geometry
            if (geometry != null) {
              val feature = kotlinx.serialization.json.JsonObject(mapOf("geometry" to geometry))
              org.gratisgis.field.feature.map.GeoBounds.ofGeoJsonFeatures(listOf(feature))
                ?.let { controller.fitBounds(it, with(density) { covered.roundToPx() }) }
            }
          },
          onEdit = { onChange(ref.inMode(FeatureMode.Edit)) },
          onMove = { onChange(ref.inMode(FeatureMode.Move)) },
          onNavigate = { onChange(ref.inMode(FeatureMode.Navigate)) },
          onClose = { onChange(null) },
          onDeleted = {
            refreshMap()
            onChange(parent)
          },
          onBackToParent = parent?.let { p -> { onChange(p) } },
          onCoveredHeightChange = { covered = it; onPanelHeightChange(it) },
          onOpenRelated = { link, row ->
            onChange(
              FeatureRef(
                collectionId = ref.collectionId,
                dataLayerId = link.dataLayerId,
                layerKey = link.childLayerKey,
                globalId = row.globalId,
                parent = ref.toJson(),
              ),
            )
          },
          onAddRelated = { link ->
            if (!link.isTable) {
              val placed = RelatedPlacement.point(app, ref, link, vm.geometry, st.title)
              if (placed != null) onPlaceRelated(placed)
              else android.widget.Toast.makeText(app, app.getString(R.string.related_need_place), android.widget.Toast.LENGTH_LONG).show()
            } else {
              onAddRelated(
                org.gratisgis.field.ui.FormEntryDestination(
                  collectionId = ref.collectionId,
                  dataLayerId = link.dataLayerId,
                  layerKey = link.childLayerKey,
                  parentId = ref.globalId,
                  parentTitle = st.title,
                ),
              )
            }
          },
        )
      }

      FeatureMode.Edit -> {
        // The edit in progress, kept in saved state so a killed process does not lose it.
        // A long edit stays out of saved state (see SavedEditText): the database copy brings it back after the app is ended.
        var heldEdit by androidx.compose.runtime.saveable.rememberSaveable(ref.openId) { mutableStateOf<String?>(null) }
        // The id of this edit, so a restored screen still knows its own stored row from one put there by something else.
        var heldEditId by androidx.compose.runtime.saveable.rememberSaveable(ref.openId) { mutableStateOf<String?>(null) }
        val vm: FeatureEditViewModel = viewModel(
          key = "feature-edit:${ref.openId}",
          factory = viewModelFactory {
            initializer { FeatureEditViewModel(app, ref, heldEdit, heldEditId, { heldEditId = it }) { heldEdit = SavedEditText.of(it) } }
          },
        )
        val st by vm.state.collectAsStateWithLifecycle()
        var askDiscard by remember { mutableStateOf(false) }
        val leaveNow = { vm.leave { onChange(ref.inMode(FeatureMode.Details)) } }
        // Back never throws away work without asking.
        // While a save is under way Back does nothing: a second way out would delete the photos being sent.
        val back = { if (vm.isBusy) Unit else if (vm.isDirty()) askDiscard = true else leaveNow() }
        if (askDiscard) {
          org.gratisgis.field.ui.DiscardEditDialog(
            onConfirm = {
              askDiscard = false
              leaveNow()
            },
            onCancel = { askDiscard = false },
          )
        }
        var galleryFor by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf<String?>(null) }
        val gallery = androidx.activity.compose.rememberLauncherForActivityResult(
          androidx.activity.result.contract.ActivityResultContracts.PickMultipleVisualMedia(org.gratisgis.field.feature.camera.GalleryPhotoImporter.MAX_PICK),
        ) { uris ->
          val key = galleryFor
          galleryFor = null
          if (uris.isNotEmpty() && key != null) vm.addGalleryPhotos(key, uris)
        }
        var fileFor by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf<String?>(null) }
        val filePicker = androidx.activity.compose.rememberLauncherForActivityResult(
          androidx.activity.result.contract.ActivityResultContracts.OpenDocument(),
        ) { uri ->
          val key = fileFor
          fileFor = null
          if (uri != null && key != null) vm.addPickedFile(key, uri)
        }
        // A voice recording opens over the form; Back closes it and the clip is kept.
        var audioFor by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf<String?>(null) }
        BackHandler(enabled = audioFor != null) { audioFor = null }
        var videoFor by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf<String?>(null) }
        BackHandler(enabled = videoFor != null) { videoFor = null }
        // A path or area is drawn on a map over the form; Back from the map keeps the points.
        var shapeFor by androidx.compose.runtime.saveable.rememberSaveable { mutableStateOf<String?>(null) }
        val shapeKept by vm.shapeDrafts.keys.collectAsStateWithLifecycle()
        BackHandler(enabled = shapeFor != null) {
          vm.shapeWalker.stop()
          vm.shapeDrafts.flush()
          shapeFor = null
        }
        BackHandler(enabled = audioFor == null && videoFor == null && shapeFor == null) { back() }
        Surface(
          Modifier
            .fillMaxSize()
            // The map is still under the form: do not let a touch on empty form reach it.
            .pointerInput(Unit) {
              awaitPointerEventScope {
                while (true) awaitPointerEvent().changes.forEach { it.consume() }
              }
            }
            .testTag("feature.edit.form"),
          color = MaterialTheme.colorScheme.background,
        ) {
          val isOnline by vm.online.collectAsStateWithLifecycle()
          val pickMissing by produceState(emptyList<String>(), st.model, st.snapshot, isOnline) { value = vm.pickMissing(st.model, st.snapshot) }
          Box(Modifier.statusBarsPadding()) {
          FormScreenContent(
            pickMissing = pickMissing,
            title = stringResource(R.string.edit_title, st.layerLabel),
            model = st.model,
            snapshot = st.snapshot,
            callbacks = FormCallbacks(
              onAnswer = vm::setAnswer,
              onTakePhoto = { question -> onTakePhoto(vm.photoTarget(question)) },
              onPickPhoto = { question ->
                galleryFor = question
                gallery.launch(
                  androidx.activity.result.PickVisualMediaRequest(
                    androidx.activity.result.contract.ActivityResultContracts.PickVisualMedia.ImageOnly,
                  ),
                )
              },
              onRemovePhoto = vm::removePhoto,
              onSaveSignature = vm::saveSignature,
              storedFiles = { question -> st.storedFiles[question].orEmpty() },
              lockedRepeats = st.lockedRepeats,
              onRemoveStored = vm::removeStored,
              onAddEntry = vm::addEntry,
              onRemoveEntry = vm::removeEntry,
              onRecordAudio = { question -> audioFor = question },
              fileRoom = vm::fileRoom,
              onRecordVideo = { question -> videoFor = question },
              onPickFile = { question, accept ->
                fileFor = question
                filePicker.launch(org.gratisgis.field.feature.forms.model.AcceptFilter.mimeTypes(accept).toTypedArray())
              },
              loadPicture = { address, edge -> app.pictures.bitmap(address, edge) },
              sketchDrafts = vm.sketchDrafts,
              onDrawShape = { question -> shapeFor = question },
              describeShape = { type, answer -> org.gratisgis.field.ui.formcapture.ShapeWords.describe(app.resources, type, answer) },
              describePick = { _, answer -> vm.pickName(answer) },
              shapeDraftKept = { question -> question in shapeKept },
              currentLocation = vm::currentLocation,
            ),
            busy = st.busy,
            message = st.message,
            drainOnly = st.drainOnly,
            onBack = { back() },
            onSaveDraft = {},
            onSubmit = {
              vm.submit {
                refreshMap()
                onChange(ref.inMode(FeatureMode.Details))
              }
            },
            showSaveDraft = false,
            submitLabel = stringResource(FormsR.string.form_save_changes),
            blobs = st.blobs,
            attachments = org.gratisgis.field.feature.forms.ui.FormAttachments(st.attachments, st.canAttach, st.existingAttachments, st.existingItems, vm::deleteExisting),
          )
          val recording = audioFor
          val owner = vm.account()
          if (recording != null && owner != null) {
            Surface(Modifier.fillMaxSize().safeDrawingPadding(), color = MaterialTheme.colorScheme.background) {
              org.gratisgis.field.feature.camera.AudioRecorderScreen(
                target = vm.photoTarget(recording),
                account = owner,
                store = vm.blobStore,
                results = vm.photoResults,
                onDone = { audioFor = null },
                maxSeconds = vm.question(recording)?.maxDurationSec,
                late = vm.lateClips,
              )
            }
          }
          val drawing = shapeFor
          if (drawing != null) {
            Surface(Modifier.fillMaxSize().safeDrawingPadding(), color = MaterialTheme.colorScheme.background) {
              org.gratisgis.field.ui.formcapture.DrawShapeScreen(viewModel = vm, questionKey = drawing, onDone = { shapeFor = null })
            }
          }
          val filming = videoFor
          if (filming != null && owner != null) {
            Surface(Modifier.fillMaxSize().safeDrawingPadding(), color = MaterialTheme.colorScheme.background) {
              org.gratisgis.field.feature.camera.VideoRecorderScreen(
                target = vm.photoTarget(filming),
                account = owner,
                store = vm.blobStore,
                results = vm.photoResults,
                onDone = { videoFor = null },
                maxSeconds = vm.question(filming)?.maxDurationSec,
                maxBytes = vm.question(filming)?.maxBytes,
                late = vm.lateClips,
              )
            }
          }
          }
        }
      }

      FeatureMode.Navigate -> {
        val loader = remember { FeatureLoader(app) }
        val feature by produceState<LoadedFeature?>(null, ref.openId) { value = loader.load(ref) }
        val loaded = feature
        // Back goes to the details, as from the other modes; the feature stays picked out.
        BackHandler { onChange(ref.inMode(FeatureMode.Details)) }
        LaunchedEffect(loaded) {
          val shape = VertexEdit.of(loaded?.geometry)
          if (shape != null) controller.setSketch(org.gratisgis.field.feature.map.MapSketch.editing(shape.kind, shape.vertices, null))
        }
        DisposableEffect(ref.openId) { onDispose { controller.clearSketch() } }
        if (loaded != null) {
          NavigateOverlay(
            location = app.locationSource,
            geometry = loaded.geometry,
            title = loaded.layer.label,
            onClose = { onChange(null) },
            modifier = Modifier.align(Alignment.TopCenter).padding(top = headerBottom() + 48.dp),
          )
        }
      }

      FeatureMode.Move -> {
        val scope = rememberCoroutineScope()
        val loader = remember { FeatureLoader(app) }
        val vm: GeometryEditViewModel = viewModel(
          key = "feature-move:${ref.openId}",
          factory = viewModelFactory {
            initializer { GeometryEditViewModel(app.locationSource, FieldEnginePlacement { app.engine.await() }) }
          },
        )
        var moveError by remember { mutableStateOf<String?>(null) }
        val feature by produceState<LoadedFeature?>(null, ref.openId) { value = loader.load(ref) }
        val loaded = feature
        LaunchedEffect(loaded) {
          if (loaded != null) {
            val edit = VertexEdit.of(loaded.geometry)
            // A rotation loads the feature again; a move already in progress is kept.
            if (vm.state.value.edit == null) vm.start(edit)
            edit?.vertices?.firstOrNull()?.let { controller.centerOn(LatLon(it.lat, it.lon), zoom = controller.focusZoom(17.0)) }
          }
        }
        val back = {
          vm.cancel()
          onChange(ref.inMode(FeatureMode.Details))
        }
        BackHandler { back() }
        GeometryEditOverlay(
          viewModel = vm,
          location = app.locationSource,
          controller = controller,
          title = loaded?.layer?.label.orEmpty(),
          onPanelHeightChange = onPanelHeightChange,
          onDone = { moved ->
            val current = loaded ?: return@GeometryEditOverlay
            scope.launch {
              val failure = runCatching { loader.queueUpdate(ref, current, JsonObject(emptyMap()), moved.geometry) }.exceptionOrNull()
              if (failure == null) {
                refreshMap()
                onChange(ref.inMode(FeatureMode.Details))
              } else {
                // Stay in Move: the person must not believe the move was saved.
                moveError = failure.message ?: failure.toString()
              }
            }
          },
          onCancel = { back() },
        )
        moveError?.let {
          Text(
            it,
            color = MaterialTheme.colorScheme.error,
            style = MaterialTheme.typography.bodySmall,
            modifier = Modifier.align(Alignment.TopCenter).padding(top = headerBottom() + 48.dp).testTag("feature.move.error"),
          )
        }
      }
    }
  }
}
