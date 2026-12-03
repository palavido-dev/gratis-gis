// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import android.Manifest
import android.content.pm.PackageManager
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.view.PreviewView
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.BarcodeFormat
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The barcode scanner for a form's barcode question: a live preview, and
 * the first code ZXing reads is handed to [onResult] once. The question
 * always has a text box too, so a person with a dark site or a worn
 * label can type the number; Cancel just closes this.
 */
@Composable
fun BarcodeScannerScreen(
  onResult: (String) -> Unit,
  onCancel: () -> Unit,
  modifier: Modifier = Modifier,
  formats: Set<BarcodeFormat>? = null,
) {
  val context = LocalContext.current
  val lifecycleOwner = LocalLifecycleOwner.current
  var granted by remember {
    mutableStateOf(ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
  }
  val askPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted = it }
  var problem by remember { mutableStateOf<Int?>(null) }
  val previewView = remember {
    PreviewView(context).apply {
      implementationMode = PreviewView.ImplementationMode.COMPATIBLE
      scaleType = PreviewView.ScaleType.FILL_CENTER
    }
  }
  val analysisExecutor = remember { Executors.newSingleThreadExecutor() }
  val delivered = remember { AtomicBoolean(false) }
  var provider by remember { mutableStateOf<androidx.camera.lifecycle.ProcessCameraProvider?>(null) }

  LaunchedEffect(granted) {
    if (!granted) return@LaunchedEffect
    try {
      val cameras = awaitCameraProvider(context)
      val preview = Preview.Builder().build().also { it.surfaceProvider = previewView.surfaceProvider }
      val analysis = ImageAnalysis.Builder()
        .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
        .setOutputImageFormat(ImageAnalysis.OUTPUT_IMAGE_FORMAT_YUV_420_888)
        .build()
      analysis.setAnalyzer(analysisExecutor) { image ->
        try {
          if (delivered.get()) return@setAnalyzer
          val plane = image.planes[0]
          val width = image.width
          val height = image.height
          val rowStride = plane.rowStride
          val buffer = plane.buffer
          // The Y plane's rows can be padded; the decoder wants them packed.
          val luma = ByteArray(width * height)
          for (row in 0 until height) {
            buffer.position(row * rowStride)
            buffer.get(luma, row * width, width)
          }
          val text = BarcodeDecoder.decode(luma, width, height, formats, image.imageInfo.rotationDegrees)
          if (text != null && delivered.compareAndSet(false, true)) {
            ContextCompat.getMainExecutor(context).execute { onResult(text) }
          }
        } catch (t: Throwable) {
          // A frame that cannot be read is skipped; the next one is tried.
        } finally {
          image.close()
        }
      }
      val selector = if (cameras.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)) CameraSelector.DEFAULT_BACK_CAMERA else CameraSelector.DEFAULT_FRONT_CAMERA
      cameras.unbindAll()
      cameras.bindToLifecycle(lifecycleOwner, selector, preview, analysis)
      provider = cameras
      problem = null
    } catch (t: Throwable) {
      problem = R.string.camera_unavailable
    }
  }
  DisposableEffect(Unit) {
    onDispose {
      provider?.unbindAll()
      analysisExecutor.shutdown()
    }
  }

  Column(modifier.fillMaxSize().testTag("screen.barcode")) {
    Box(Modifier.weight(1f).fillMaxWidth()) {
      if (granted) {
        AndroidView(factory = { previewView }, modifier = Modifier.fillMaxSize())
      } else {
        Column(
          Modifier.fillMaxSize().padding(24.dp),
          verticalArrangement = Arrangement.Center,
          horizontalAlignment = Alignment.CenterHorizontally,
        ) {
          Text(stringResource(R.string.barcode_permission_body))
          Button(
            onClick = { askPermission.launch(Manifest.permission.CAMERA) },
            modifier = Modifier.padding(top = 16.dp).testTag("barcode.permission.allow"),
          ) { Text(stringResource(R.string.camera_permission_allow)) }
        }
      }
      problem?.let {
        Text(stringResource(it), modifier = Modifier.align(Alignment.TopCenter).padding(16.dp).testTag("barcode.problem"))
      }
    }
    Text(stringResource(R.string.barcode_hint), modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp))
    OutlinedButton(
      onClick = onCancel,
      modifier = Modifier.padding(16.dp).testTag("barcode.cancel"),
    ) { Text(stringResource(R.string.barcode_cancel)) }
  }
}
