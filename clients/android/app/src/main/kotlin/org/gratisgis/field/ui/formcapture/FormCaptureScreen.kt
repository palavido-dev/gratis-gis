// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.ui.formcapture

import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.saveable.Saver
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.produceState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import org.gratisgis.field.feature.camera.AudioRecorderScreen
import org.gratisgis.field.feature.camera.VideoRecorderScreen
import org.gratisgis.field.feature.camera.BarcodeDecoder
import org.gratisgis.field.feature.camera.BarcodeScannerScreen
import org.gratisgis.field.feature.camera.PhotoTarget
import org.gratisgis.field.feature.forms.model.AcceptFilter
import org.gratisgis.field.feature.forms.ui.FormAttachments
import org.gratisgis.field.feature.forms.ui.FormCallbacks
import org.gratisgis.field.feature.forms.ui.FormScreenContent

/** A full-screen capture shown over the form while it is open. */
private sealed interface FormOverlay {
  data class Scan(val questionKey: String) : FormOverlay
  data class Audio(val questionKey: String, val maxSeconds: Int?) : FormOverlay
  data class Video(val questionKey: String, val maxSeconds: Int?) : FormOverlay
  data class PickOnMap(val questionKey: String) : FormOverlay
  data class DrawShape(val questionKey: String) : FormOverlay
}

/** Survives a rotation: the system file picker and a recording can both outlive the activity. */
private val OverlaySaver = Saver<FormOverlay?, List<Any>>(
  save = { o ->
    when (o) {
      is FormOverlay.Scan -> listOf("scan", o.questionKey)
      is FormOverlay.Audio -> listOf("audio", o.questionKey, o.maxSeconds ?: -1)
      is FormOverlay.Video -> listOf("video", o.questionKey, o.maxSeconds ?: -1)
      is FormOverlay.PickOnMap -> listOf("map", o.questionKey)
      is FormOverlay.DrawShape -> listOf("shape", o.questionKey)
      null -> emptyList()
    }
  },
  restore = { l ->
    when (l.firstOrNull()) {
      "scan" -> FormOverlay.Scan(l[1] as String)
      "audio" -> FormOverlay.Audio(l[1] as String, (l[2] as Int).takeIf { it >= 0 })
      "video" -> FormOverlay.Video(l[1] as String, (l[2] as Int).takeIf { it >= 0 })
      "map" -> FormOverlay.PickOnMap(l[1] as String)
      "shape" -> FormOverlay.DrawShape(l[1] as String)
      else -> null
    }
  },
)

/**
 * Screen `1f` (and `1g` for a form with page breaks). [onTakePhoto]
 * opens the camera for a photo question, wired here so
 * `:feature:forms` never depends on `:feature:camera`: the form calls
 * it with the question key, `:app` pushes the camera with the record's
 * target, and the photos come back through the camera's result holder
 * (see [FormCaptureViewModel]). The barcode scanner and the audio
 * recorder open over the form instead; the file picker is the system's.
 */
@Composable
fun FormCaptureScreen(
  viewModel: FormCaptureViewModel,
  onBack: () -> Unit,
  onSubmitted: () -> Unit,
  modifier: Modifier = Modifier,
  onTakePhoto: (PhotoTarget) -> Unit = {},
  onDiscard: (() -> Unit)? = null,
  /** True when the form sits in a sheet over the map. */
  embedded: Boolean = false,
  locationBar: (@Composable () -> Unit)? = null,
  /** The map's hands-free microphone, when a session is on; the form then listens through it and does not close it. */
  voiceSession: org.gratisgis.field.feature.forms.voice.VoiceMic? = null,
  /** In a hands-free session, "point" saves this record and then asks for the next one. */
  onNextPoint: (() -> Unit)? = null,
) {
  val s by viewModel.state.collectAsStateWithLifecycle()
  var overlay by rememberSaveable(stateSaver = OverlaySaver) { mutableStateOf<FormOverlay?>(null) }
  var pickingFor by rememberSaveable { mutableStateOf<String?>(null) }
  // Back closes a capture screen, not the form under it (a recording stops and is kept).
  BackHandler(enabled = overlay != null) {
    // Leaving the map ends a walk (the points stay); the phone locking or another app opening does not.
    if (overlay is FormOverlay.DrawShape) {
      viewModel.shapeWalker.stop()
      viewModel.shapeDrafts.flush()
    }
    overlay = null
  }
  val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
    val key = pickingFor
    pickingFor = null
    if (uri != null && key != null) viewModel.addPickedFile(key, uri)
  }

  // The system photo picker: no storage permission, and on phones older than the
  // system picker the support library falls back to the document picker.
  var galleryFor by rememberSaveable { mutableStateOf<String?>(null) }
  val gallery = rememberLauncherForActivityResult(ActivityResultContracts.PickMultipleVisualMedia(org.gratisgis.field.feature.camera.GalleryPhotoImporter.MAX_PICK)) { uris ->
    val key = galleryFor
    galleryFor = null
    if (uris.isNotEmpty() && key != null) viewModel.addGalleryPhotos(key, uris)
  }

  // Say the answers and see them land in the form; "done" submits, as the button does.
  val voice = org.gratisgis.field.feature.forms.voice.rememberVoiceInput(
    model = s.model,
    snapshot = s.snapshot,
    onAnswer = viewModel::setAnswer,
    onDone = { saved, refused -> viewModel.submit({ saved(); onSubmitted() }, refused) },
    session = voiceSession,
    onNextPoint = onNextPoint,
  )

  // Leaving could not write the draft: the form stays open and asks what to do.
  val context = androidx.compose.ui.platform.LocalContext.current
  val shapeDraftKeys by viewModel.shapeDrafts.keys.collectAsStateWithLifecycle()
  if (s.leaveFailed) {
    org.gratisgis.field.ui.DraftNotSavedDialogs(
      onRetry = viewModel::retryLeave,
      onStay = viewModel::stayAfterFailedSave,
      onLeave = viewModel::leaveWithoutSaving,
    )
  }
  // The question a capture screen was opened from, kept until that screen closes so the question can take the focus back.
  var openedFrom by remember { mutableStateOf<String?>(null) }
  var focusBack by remember { mutableStateOf<String?>(null) }
  // The photo camera is a screen of its own, so the form leaves the composition while it is open and comes back new:
  // the question it was opened from is kept across that, and takes the focus back once the form is on screen again.
  var cameraFrom by rememberSaveable { mutableStateOf<String?>(null) }
  LaunchedEffect(Unit) {
    cameraFrom?.let {
      focusBack = it
      cameraFrom = null
    }
  }
  // The question takes the focus in the frame after this is set. If it is not on screen (another page, a hidden or
  // removed question) nothing answers, and the request is dropped, not kept for when that question shows up again.
  LaunchedEffect(focusBack) {
    if (focusBack != null) {
      androidx.compose.runtime.withFrameNanos { }
      androidx.compose.runtime.withFrameNanos { }
      focusBack = null
    }
  }
  LaunchedEffect(overlay) {
    val now = when (val o = overlay) {
      is FormOverlay.Scan -> o.questionKey
      is FormOverlay.Audio -> o.questionKey
      is FormOverlay.Video -> o.questionKey
      is FormOverlay.PickOnMap -> o.questionKey
      is FormOverlay.DrawShape -> o.questionKey
      null -> null
    }
    if (now != null) {
      openedFrom = now
    } else if (openedFrom != null) {
      focusBack = openedFrom
      openedFrom = null
    }
  }
  val isOnline by viewModel.online.collectAsStateWithLifecycle()
  val pickMissing by produceState(emptyList<String>(), s.model, s.snapshot, isOnline) { value = viewModel.pickMissing(s.model, s.snapshot) }
  Box(modifier.fillMaxSize()) {
    FormScreenContent(
      title = s.layerLabel,
      pickMissing = pickMissing,
      model = s.model,
      snapshot = s.snapshot,
      callbacks = FormCallbacks(
        onAnswer = viewModel::setAnswer,
        onTakePhoto = { question ->
          cameraFrom = question
          onTakePhoto(viewModel.photoTarget(question))
        },
        onPickPhoto = { question ->
          galleryFor = question
          gallery.launch(PickVisualMediaRequest(ActivityResultContracts.PickVisualMedia.ImageOnly))
        },
        onRemovePhoto = viewModel::removePhoto,
        onAddEntry = viewModel::addEntry,
        onRemoveEntry = viewModel::removeEntry,
        onSaveSignature = viewModel::saveSignature,
        onScanBarcode = { question -> overlay = FormOverlay.Scan(question) },
        onRecordAudio = { question -> overlay = FormOverlay.Audio(question, viewModel.question(question)?.maxDurationSec) },
        fileRoom = viewModel::fileRoom,
        onRecordVideo = { question -> overlay = FormOverlay.Video(question, viewModel.question(question)?.maxDurationSec) },
        onPickFile = { question, accept ->
          pickingFor = question
          picker.launch(AcceptFilter.mimeTypes(accept).toTypedArray())
        },
        currentLocation = viewModel::currentLocation,
        onPickOnMap = { question -> overlay = FormOverlay.PickOnMap(question) },
        onDrawShape = { question -> overlay = FormOverlay.DrawShape(question) },
        describeShape = { type, answer -> ShapeWords.describe(context.resources, type, answer) },
        describePick = { _, answer -> viewModel.pickName(answer) },
        shapeDraftKept = { question -> question in shapeDraftKeys },
        loadPicture = { address, edge -> (context.applicationContext as org.gratisgis.field.FieldApplication).pictures.bitmap(address, edge) },
        sketchDrafts = viewModel.sketchDrafts,
        focusBack = focusBack,
        onFocusBackDone = { focusBack = null },
      ),
      busy = s.busy,
      message = s.message,
      drainOnly = s.drainOnly,
      onBack = onBack,
      // Save draft keeps the draft and closes the form (with "Draft saved"), as Close does.
      onSaveDraft = onBack,
      onSubmit = { viewModel.submit(onSubmitted) },
      modifier = Modifier.fillMaxSize(),
      blobs = s.blobs,
      onDiscard = onDiscard,
      driftWarning = s.driftWarning,
      onDismissDrift = viewModel::dismissDrift,
      embedded = embedded,
      // A related record says which feature it is for, where the map form shows its place.
      locationBar = s.parentTitle.let { title ->
        if (title == null) {
          locationBar
        } else {
          val withBanner: @Composable () -> Unit = {
            RelatedParentBanner(title)
            if (locationBar != null) locationBar()
          }
          withBanner
        }
      },
      attachments = FormAttachments(s.attachments, s.canAttach),
      voice = voice,
    )
    val open = overlay
    // A screen over the form (scanner, recorder, map) takes the keyboard down: the field behind it keeps its focus
    // otherwise, and the keyboard would sit over the new screen's buttons.
    val focus = androidx.compose.ui.platform.LocalFocusManager.current
    LaunchedEffect(open != null) { if (open != null) focus.clearFocus() }
    if (open != null) {
      Surface(Modifier.fillMaxSize().safeDrawingPadding(), color = MaterialTheme.colorScheme.background) {
        when (open) {
          is FormOverlay.Scan -> BarcodeScannerScreen(
            onResult = { text ->
              overlay = null
              viewModel.scanned(open.questionKey, text)
            },
            onCancel = { overlay = null },
            formats = BarcodeDecoder.formatsOf(viewModel.question(open.questionKey)?.formats),
          )
          is FormOverlay.PickOnMap -> PickOnMapScreen(
            viewModel = viewModel,
            questionKey = open.questionKey,
            onPicked = { lat, lon ->
              overlay = null
              viewModel.pickedOnMap(open.questionKey, lat, lon)
            },
            onCancel = { overlay = null },
          )
          is FormOverlay.DrawShape -> DrawShapeScreen(
            viewModel = viewModel,
            questionKey = open.questionKey,
            onDone = { overlay = null },
          )
          is FormOverlay.Audio -> {
            val account = viewModel.account()
            if (account == null) {
              LaunchedEffect(Unit) { overlay = null }
            } else {
              AudioRecorderScreen(
                target = viewModel.photoTarget(open.questionKey),
                account = account,
                store = viewModel.blobStore,
                results = viewModel.photoResults,
                onDone = { overlay = null },
                maxSeconds = open.maxSeconds,
                late = viewModel.lateClips,
              )
            }
          }
          is FormOverlay.Video -> {
            val account = viewModel.account()
            if (account == null) {
              LaunchedEffect(Unit) { overlay = null }
            } else {
              VideoRecorderScreen(
                target = viewModel.photoTarget(open.questionKey),
                account = account,
                store = viewModel.blobStore,
                results = viewModel.photoResults,
                onDone = { overlay = null },
                maxSeconds = open.maxSeconds,
                maxBytes = viewModel.question(open.questionKey)?.maxBytes,
                late = viewModel.lateClips,
              )
            }
          }
        }
      }
    }
  }
}

/** "For Outfall 12": the feature a related record is being added under, so a crew never files it under the wrong one. */
@Composable
private fun RelatedParentBanner(title: String) {
  Surface(
    color = MaterialTheme.colorScheme.primary.copy(alpha = 0.10f),
    modifier = Modifier.fillMaxWidth().testTag("form.related_parent"),
  ) {
    Text(
      stringResource(org.gratisgis.field.R.string.related_parent_banner, title),
      style = MaterialTheme.typography.labelLarge,
      color = MaterialTheme.colorScheme.primary,
      modifier = Modifier.padding(horizontal = 24.dp, vertical = 8.dp),
    )
  }
}
