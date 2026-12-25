// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageCapture
import androidx.camera.core.ImageCaptureException
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.Image
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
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
import androidx.compose.runtime.rememberCoroutineScope
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.SupervisorJob
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobEntity
import org.gratisgis.field.core.database.BlobStore
import android.util.Size
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * The camera (design 1j): a dark screen with Done and a photo count on top,
 * a live preview with a position stamp, a round shutter, flash, and a strip of
 * the photos taken for this question with delete. It stays open between shots.
 *
 * A photo is saved the moment it is taken (see [PhotoSaver]), so
 * leaving the screen any way at all loses nothing. Each saved photo's
 * blob id goes to [results] under the question key; the form renders
 * from there.
 */
@Composable
fun CameraScreen(
  target: PhotoTarget,
  account: AccountScope,
  store: BlobStore,
  results: PhotoResultHolder,
  onDone: () -> Unit,
  modifier: Modifier = Modifier,
  fixes: FixProvider = FixProvider { null },
  /** The gallery copier while "also save photos to the gallery" is on, else null. Asked at each shot. */
  gallery: () -> GalleryCopy? = { null },
  /**
   * Where a shot is saved. It must outlive this screen: a photo being saved is never dropped because the screen went
   * away (a turn of the phone, the system closing it), and it still reaches the form and its draft.
   */
  saveScope: CoroutineScope = ShotSaveScope,
) {
  val context = LocalContext.current
  val lifecycleOwner = LocalLifecycleOwner.current
  val scope = rememberCoroutineScope()
  val appContext = remember { context.applicationContext }
  // False once this screen is gone: a failed save then says so in a toast, as the screen can no longer.
  val screenShown = remember { java.util.concurrent.atomic.AtomicBoolean(true) }
  DisposableEffect(Unit) { onDispose { screenShown.set(false) } }
  val currentGallery by rememberUpdatedState(gallery)
  val saver = remember(store) { PhotoSaver(store) { currentGallery() } }

  var granted by remember {
    mutableStateOf(ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
  }
  val askPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted = it }

  val ids = results.photos.collectAsStateWithLifecycle().value[target.questionKey].orEmpty()
  val rows by remember(ids) { store.observe(ids) }.collectAsStateWithLifecycle(initialValue = emptyList())
  // Keep the order the photos were taken in.
  val photos = remember(rows, ids) { ids.mapNotNull { id -> rows.firstOrNull { it.id == id } } }

  var imageCapture by remember { mutableStateOf<ImageCapture?>(null) }
  var provider by remember { mutableStateOf<ProcessCameraProvider?>(null) }
  var flash by remember { mutableIntStateOf(ImageCapture.FLASH_MODE_OFF) }
  // From the shutter to the end of the capture, a few hundred milliseconds: leaving then ends the capture.
  var capturing by remember { mutableStateOf(false) }
  // The capture is done and the photo is being saved. It goes on if the person leaves.
  var saving by remember { mutableStateOf(false) }
  val busy = capturing || saving
  // Done and Back wait only for the capture, and never longer than a few seconds.
  var leaveBlocked by remember { mutableStateOf(false) }
  // Back pressed during the capture: the screen closes when it is over, unless it failed.
  var leaveWhenSaved by remember { mutableStateOf(false) }
  LaunchedEffect(capturing) {
    if (capturing) {
      kotlinx.coroutines.delay(CAPTURE_WAIT_MS)
      leaveBlocked = false
    }
  }
  // Counts successful shots only, so a delete, a retake or reopening the camera never says "Saved".
  var shots by remember { mutableIntStateOf(0) }
  var problem by remember { mutableStateOf<Int?>(null) }
  val previewView = remember {
    PreviewView(context).apply {
      // TextureView underneath: the most forgiving on emulators and old devices.
      implementationMode = PreviewView.ImplementationMode.COMPATIBLE
      scaleType = PreviewView.ScaleType.FILL_CENTER
    }
  }

  LaunchedEffect(granted) {
    if (!granted) return@LaunchedEffect
    try {
      val cameras = awaitCameraProvider(context)
      val preview = Preview.Builder().build().also { it.surfaceProvider = previewView.surfaceProvider }
      val capture = ImageCapture.Builder()
        .setCaptureMode(ImageCapture.CAPTURE_MODE_MINIMIZE_LATENCY)
        .setResolutionSelector(
          ResolutionSelector.Builder()
            .setResolutionStrategy(
              ResolutionStrategy(Size(PhotoSizing.MAX_EDGE, PhotoSizing.MAX_EDGE * 3 / 4), ResolutionStrategy.FALLBACK_RULE_CLOSEST_LOWER_THEN_HIGHER),
            )
            .build(),
        )
        .build()
      val selector = if (cameras.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)) CameraSelector.DEFAULT_BACK_CAMERA else CameraSelector.DEFAULT_FRONT_CAMERA
      cameras.unbindAll()
      cameras.bindToLifecycle(lifecycleOwner, selector, preview, capture)
      provider = cameras
      imageCapture = capture
      problem = null
    } catch (t: Throwable) {
      problem = R.string.camera_unavailable
    }
  }
  LaunchedEffect(flash, imageCapture) { imageCapture?.flashMode = flash }
  DisposableEffect(Unit) {
    onDispose {
      provider?.unbindAll()
      imageCapture = null
    }
  }

  val full = target.maxPhotos?.let { photos.size >= it } == true
  fun shoot() {
    val capture = imageCapture ?: return
    if (busy) return
    if (full) {
      problem = R.string.camera_limit_reached
      return
    }
    capturing = true
    leaveBlocked = true
    problem = null
    // The form of this record waits for this shot before it submits or closes.
    val shot = results.shotStarted(target.recordKey)
    try {
    capture.takePicture(
      ContextCompat.getMainExecutor(context),
      object : ImageCapture.OnImageCapturedCallback() {
        override fun onCaptureSuccess(image: ImageProxy) {
          val rotation = image.imageInfo.rotationDegrees
          val frame = try {
            image.toBitmap()
          } catch (t: Throwable) {
            null
          } finally {
            image.close()
          }
          // The capture is over: the save goes on in its own scope, so leaving no longer matters to it.
          saving = true
          capturing = false
          leaveBlocked = false
          saveScope.launch {
            // The form stops waiting the moment the photo is in it (or is known not to go in), not when the gallery copy is made.
            var shotOver = false
            fun endShot() {
              if (!shotOver) {
                shotOver = true
                results.shotEnded(target.recordKey, shot)
              }
            }
            try {
              CameraTestHooks.beforeSave?.invoke()
              if (frame == null) error("no frame")
              val saved = saver.save(target, account, frame, rotation, fixes.current(), copyToGallery = false)
              // The photo reaches the form first. Only a form that is still the record's own gets it.
              if (results.addIfOpen(shot, target.recordKey, target.questionKey, saved.id)) {
                endShot()
                shots += 1
                saver.copyToGallery(saved)
              } else {
                endShot()
                // The form of this record was closed before the photo was ready, and it must never go into another
                // record's form. Say so, and say what is true about the photo.
                val copied = saver.copyToGallery(saved)
                runCatching { store.delete(saved.id) }
                val text = if (copied) R.string.camera_photo_not_added_gallery else R.string.camera_photo_not_added
                problem = text
                android.widget.Toast.makeText(appContext, text, android.widget.Toast.LENGTH_LONG).show()
              }
            } catch (t: Throwable) {
              if (t is kotlinx.coroutines.CancellationException) throw t
              problem = R.string.camera_save_failed
              // The person stays to read why.
              leaveWhenSaved = false
              // A photo is never lost without a word, also when the screen is already gone.
              if (!screenShown.get()) android.widget.Toast.makeText(appContext, R.string.camera_save_failed, android.widget.Toast.LENGTH_LONG).show()
            } finally {
              saving = false
              endShot()
            }
          }
        }

        override fun onError(exception: ImageCaptureException) {
          problem = R.string.camera_save_failed
          leaveWhenSaved = false
          // The capture ended without a photo: no word may be lost with the screen.
          if (!screenShown.get()) android.widget.Toast.makeText(appContext, R.string.camera_save_failed, android.widget.Toast.LENGTH_LONG).show()
          capturing = false
          leaveBlocked = false
          results.shotEnded(target.recordKey, shot)
        }
      },
    )
    } catch (t: Throwable) {
      results.shotEnded(target.recordKey, shot)
      capturing = false
      leaveBlocked = false
      problem = R.string.camera_save_failed
    }
  }

  fun delete(id: String) {
    scope.launch {
      store.delete(id)
      results.remove(target.questionKey, id)
    }
  }

  // Done and Back wait while the shot is being captured: leaving then ends the capture and the photo is not taken.
  BackHandler(enabled = leaveBlocked) { leaveWhenSaved = true }
  LaunchedEffect(leaveBlocked, leaveWhenSaved) { if (leaveWhenSaved && !leaveBlocked) onDone() }

  // A brief "Saved" after each shot. The camera stays open and the count climbs, so a run of
  // photos needs no trip back to the form between them.
  var savedFlash by remember { mutableStateOf(false) }
  LaunchedEffect(shots) {
    if (shots > 0) {
      savedFlash = true
      kotlinx.coroutines.delay(1200)
      savedFlash = false
    }
  }
  // The stamp reads the live fix once a second, so a wrong or missing position is seen before the shot.
  var stamp by remember { mutableStateOf(fixes.current()) }
  LaunchedEffect(fixes) {
    while (true) {
      stamp = fixes.current()
      kotlinx.coroutines.delay(1000)
    }
  }

  // A dark screen from top to bottom (design 1j), so it does not flip from light to black.
  Column(modifier.fillMaxSize().background(Color.Black).testTag("screen.camera")) {
    Row(
      Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 8.dp),
      verticalAlignment = Alignment.CenterVertically,
      horizontalArrangement = Arrangement.SpaceBetween,
    ) {
      Button(
        onClick = onDone,
        enabled = !leaveBlocked,
        colors = ButtonDefaults.buttonColors(containerColor = Color.White, contentColor = Color.Black, disabledContainerColor = Color.White.copy(alpha = 0.4f), disabledContentColor = Color.Black.copy(alpha = 0.6f)),
        modifier = Modifier.heightIn(min = 56.dp).widthIn(min = 96.dp).testTag("camera.done"),
      ) { Text(stringResource(R.string.camera_done)) }
      Text(
        stringResource(R.string.camera_photo_count, photos.size),
        color = Color.White,
        style = MaterialTheme.typography.titleMedium,
        modifier = Modifier.testTag("camera.count"),
      )
    }
    Box(Modifier.weight(1f).fillMaxWidth()) {
      if (granted) {
        AndroidView(factory = { previewView }, modifier = Modifier.fillMaxSize())
      } else {
        Column(
          Modifier.fillMaxSize().padding(24.dp),
          verticalArrangement = Arrangement.Center,
          horizontalAlignment = Alignment.CenterHorizontally,
        ) {
          Text(stringResource(R.string.camera_permission_body), color = Color.White)
          Button(
            onClick = { askPermission.launch(Manifest.permission.CAMERA) },
            modifier = Modifier.padding(top = 16.dp).heightIn(min = 56.dp).testTag("camera.permission.allow"),
          ) { Text(stringResource(R.string.camera_permission_allow)) }
        }
      }
      if (granted) {
        val fix = stamp
        Text(
          if (fix == null) stringResource(R.string.camera_stamp_no_fix) else stampText(fix),
          color = Color.White,
          style = MaterialTheme.typography.labelMedium.copy(fontFamily = FontFamily.Monospace),
          modifier = Modifier
            .align(Alignment.TopStart)
            .padding(12.dp)
            .background(Color.Black.copy(alpha = 0.55f), RoundedCornerShape(6.dp))
            .padding(horizontal = 8.dp, vertical = 4.dp)
            .testTag("camera.stamp"),
        )
      }
      if (savedFlash) {
        Text(
          stringResource(R.string.camera_saved),
          color = Color.White,
          style = MaterialTheme.typography.titleMedium,
          modifier = Modifier
            .align(Alignment.BottomCenter)
            .padding(16.dp)
            .background(Color.Black.copy(alpha = 0.6f), RoundedCornerShape(20.dp))
            .padding(horizontal = 16.dp, vertical = 8.dp)
            .testTag("camera.saved"),
        )
      }
      val shown = problem ?: if (full) R.string.camera_limit_reached else null
      shown?.let {
        Text(
          stringResource(it),
          color = Color.White,
          modifier = Modifier.align(Alignment.TopCenter).padding(16.dp).background(Color.Black.copy(alpha = 0.6f)).padding(8.dp).testTag("camera.problem"),
        )
      }
    }

    if (photos.isNotEmpty()) {
      LazyRow(
        Modifier.fillMaxWidth().padding(vertical = 8.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        contentPadding = androidx.compose.foundation.layout.PaddingValues(horizontal = 16.dp),
      ) {
        itemsIndexed(photos, key = { _, row -> row.id }) { index, row ->
          Thumbnail(row, index, onDelete = { delete(row.id) })
        }
      }
    }

    // Three equal-weight zones, so larger text wraps instead of pushing the shutter off the screen.
    Row(
      Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 12.dp),
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
        TextButton(
          onClick = { flash = nextFlash(flash) },
          colors = ButtonDefaults.textButtonColors(contentColor = Color.White),
          modifier = Modifier.heightIn(min = 56.dp).testTag("camera.flash"),
        ) { Text(stringResource(flashLabel(flash))) }
      }
      // A 76dp round shutter with a ring: a glove can find it, and it is the one thing on the row.
      val shutterLabel = stringResource(R.string.camera_shutter)
      val shutterOn = granted && imageCapture != null && !busy && !full
      // The ring is the button's own border and the white disc is its content, so the tapped
      // target is the full 76dp.
      Button(
        onClick = ::shoot,
        enabled = shutterOn,
        shape = CircleShape,
        border = androidx.compose.foundation.BorderStroke(3.dp, if (shutterOn) Color.White else Color.Gray),
        colors = ButtonDefaults.buttonColors(containerColor = Color.Transparent, disabledContainerColor = Color.Transparent),
        contentPadding = androidx.compose.foundation.layout.PaddingValues(0.dp),
        modifier = Modifier
          .size(76.dp)
          .semantics { contentDescription = shutterLabel }
          .testTag("camera.shutter"),
      ) {
        Box(Modifier.size(58.dp).background(if (shutterOn) Color.White else Color.Gray, CircleShape))
      }
      Box(Modifier.weight(1f), contentAlignment = Alignment.CenterEnd) {
        if (photos.isNotEmpty()) {
          TextButton(
            onClick = { delete(photos.last().id) },
            colors = ButtonDefaults.textButtonColors(contentColor = Color.White),
            modifier = Modifier.heightIn(min = 56.dp).testTag("camera.retake"),
          ) { Text(stringResource(R.string.camera_retake)) }
        }
      }
    }
  }
}

private fun stampText(fix: GeoFix): String {
  val accuracy = fix.accuracyMeters?.let { " ±" + Math.round(it) + " m" }.orEmpty()
  return String.format(java.util.Locale.ROOT, "%.5f, %.5f%s", fix.latitude, fix.longitude, accuracy)
}

@Composable
private fun Thumbnail(row: BlobEntity, index: Int, onDelete: () -> Unit) {
  val bitmap by produceState<ImageBitmap?>(null, row.filePath) {
    value = withContext(Dispatchers.IO) { decodeThumbnail(row.filePath) }
  }
  Column(horizontalAlignment = Alignment.CenterHorizontally) {
    Box(Modifier.size(72.dp).testTag("camera.thumb.$index")) {
      bitmap?.let { Image(it, contentDescription = stringResource(R.string.camera_photo_description, index + 1), contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize()) }
    }
    TextButton(
      onClick = onDelete,
      colors = ButtonDefaults.textButtonColors(contentColor = Color.White),
      modifier = Modifier.heightIn(min = 48.dp).testTag("camera.delete.$index"),
    ) {
      Text(stringResource(R.string.camera_delete))
    }
  }
}

private fun decodeThumbnail(path: String): ImageBitmap? {
  val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
  BitmapFactory.decodeFile(path, bounds)
  if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
  val options = BitmapFactory.Options().apply { inSampleSize = PhotoSizing.sampleSize(bounds.outWidth, bounds.outHeight, 160) }
  return BitmapFactory.decodeFile(path, options)?.asImageBitmap()
}

private fun nextFlash(mode: Int): Int = when (mode) {
  ImageCapture.FLASH_MODE_OFF -> ImageCapture.FLASH_MODE_ON
  ImageCapture.FLASH_MODE_ON -> ImageCapture.FLASH_MODE_AUTO
  else -> ImageCapture.FLASH_MODE_OFF
}

private fun flashLabel(mode: Int): Int = when (mode) {
  ImageCapture.FLASH_MODE_ON -> R.string.camera_flash_on
  ImageCapture.FLASH_MODE_AUTO -> R.string.camera_flash_auto
  else -> R.string.camera_flash_off
}

internal suspend fun awaitCameraProvider(context: Context): ProcessCameraProvider =
  suspendCancellableCoroutine { cont ->
    val future = ProcessCameraProvider.getInstance(context)
    future.addListener(
      {
        try {
          cont.resume(future.get())
        } catch (t: Throwable) {
          cont.resumeWithException(t)
        }
      },
      ContextCompat.getMainExecutor(context),
    )
  }

/** A shot being saved lives here, not on the camera screen: leaving the screen cannot cancel it. */
private const val CAPTURE_WAIT_MS = 3_000L

internal val ShotSaveScope: CoroutineScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
