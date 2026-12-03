// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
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
import androidx.compose.material3.Button
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.runtime.rememberCoroutineScope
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
 * The camera (design 1j): a live preview, a shutter, flash, a strip of
 * the photos taken for this question with delete, and Done.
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
) {
  val context = LocalContext.current
  val lifecycleOwner = LocalLifecycleOwner.current
  val scope = rememberCoroutineScope()
  val saver = remember(store) { PhotoSaver(store) }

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
  var busy by remember { mutableStateOf(false) }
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

  fun shoot() {
    val capture = imageCapture ?: return
    if (busy) return
    busy = true
    problem = null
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
          scope.launch {
            try {
              if (frame == null) error("no frame")
              val saved = saver.save(target, account, frame, rotation, fixes.current())
              results.add(target.questionKey, saved.id)
            } catch (t: Throwable) {
              problem = R.string.camera_save_failed
            } finally {
              busy = false
            }
          }
        }

        override fun onError(exception: ImageCaptureException) {
          problem = R.string.camera_save_failed
          busy = false
        }
      },
    )
  }

  fun delete(id: String) {
    scope.launch {
      store.delete(id)
      results.remove(target.questionKey, id)
    }
  }

  Column(modifier.fillMaxSize().testTag("screen.camera")) {
    Box(Modifier.weight(1f).fillMaxWidth()) {
      if (granted) {
        AndroidView(factory = { previewView }, modifier = Modifier.fillMaxSize())
      } else {
        Column(
          Modifier.fillMaxSize().padding(24.dp),
          verticalArrangement = Arrangement.Center,
          horizontalAlignment = Alignment.CenterHorizontally,
        ) {
          Text(stringResource(R.string.camera_permission_body))
          Button(
            onClick = { askPermission.launch(Manifest.permission.CAMERA) },
            modifier = Modifier.padding(top = 16.dp).testTag("camera.permission.allow"),
          ) { Text(stringResource(R.string.camera_permission_allow)) }
        }
      }
      problem?.let {
        Text(stringResource(it), modifier = Modifier.align(Alignment.TopCenter).padding(16.dp).testTag("camera.problem"))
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

    // Three equal-weight zones, so larger text wraps instead of pushing Done off the screen.
    Row(
      Modifier.fillMaxWidth().padding(16.dp),
      horizontalArrangement = Arrangement.spacedBy(8.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      Box(Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
        TextButton(onClick = { flash = nextFlash(flash) }, modifier = Modifier.testTag("camera.flash")) {
          Text(stringResource(flashLabel(flash)))
        }
      }
      Button(
        onClick = ::shoot,
        enabled = granted && imageCapture != null && !busy,
        modifier = Modifier.testTag("camera.shutter"),
      ) { Text(stringResource(R.string.camera_shutter)) }
      Column(Modifier.weight(1f), horizontalAlignment = Alignment.End) {
        if (photos.isNotEmpty()) {
          TextButton(onClick = { delete(photos.last().id) }, modifier = Modifier.testTag("camera.retake")) {
            Text(stringResource(R.string.camera_retake))
          }
        }
        OutlinedButton(onClick = onDone, modifier = Modifier.testTag("camera.done")) {
          Text(stringResource(R.string.camera_done))
        }
      }
    }
  }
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
    TextButton(onClick = onDelete, modifier = Modifier.heightIn(min = 36.dp).testTag("camera.delete.$index")) {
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
