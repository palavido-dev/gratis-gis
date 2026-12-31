// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import android.Manifest
import android.content.pm.PackageManager
import android.os.StatFs
import android.view.ViewGroup
import android.widget.MediaController
import android.widget.VideoView
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.CameraSelector
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.video.FallbackStrategy
import androidx.camera.video.FileOutputOptions
import androidx.camera.video.Quality
import androidx.camera.video.QualitySelector
import androidx.camera.video.Recorder
import androidx.camera.video.Recording
import androidx.camera.video.VideoCapture
import androidx.camera.video.VideoRecordEvent
import androidx.camera.view.PreviewView
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.AlertDialog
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
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.gratisgis.field.core.database.AccountScope
import org.gratisgis.field.core.database.BlobStore
import java.io.File
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.UUID

/**
 * What a recording may take: kept in one place so the screen and its tests agree. The portal refuses an attachment over
 * 25 MB, so the recorder is told to stop a little under that, whatever the clip's length.
 */
object VideoLimits {
  const val DEFAULT_SECONDS = 60

  /** The recorder stops at this many bytes, leaving room for the container's closing data. */
  const val SIZE_LIMIT = MediaSaver.MAX_ATTACHMENT_BYTES - 1L * 1024 * 1024

  /** The most a clip may weigh: the question's own cap when it sets one, never above the portal's 25 MB. */
  fun capFor(maxBytes: Long?): Long = minOf(maxBytes?.takeIf { it > 0 } ?: MediaSaver.MAX_ATTACHMENT_BYTES, MediaSaver.MAX_ATTACHMENT_BYTES)

  /** Where the recorder stops: a little under [capFor], so the finished file is never over it. */
  fun limitFor(maxBytes: Long?): Long {
    val cap = capFor(maxBytes)
    return (cap - 1L * 1024 * 1024).coerceAtLeast(cap / 2)
  }

  /** About 720p H.264 at this bit rate; with sound that is roughly 19 MB a minute at most. */
  const val VIDEO_BITRATE = 2_500_000

  /** Free space that must be left after a full clip. */
  const val SPARE_BYTES = 20L * 1024 * 1024

  fun seconds(maxSeconds: Int?): Int = (maxSeconds ?: DEFAULT_SECONDS).coerceIn(1, 600)

  /** The most a clip of [seconds] can take: the bit rate (plus sound) with a margin, never more than the size limit. */
  fun mostBytes(seconds: Int, limit: Long = SIZE_LIMIT): Long = minOf(limit, (VIDEO_BITRATE + 160_000L) / 8 * seconds * 12 / 10 + 2L * 1024 * 1024)

  /** Whether [freeBytes] is enough to start a clip of [seconds]. */
  fun hasRoom(freeBytes: Long, seconds: Int, limit: Long = SIZE_LIMIT): Boolean = freeBytes >= mostBytes(seconds, limit) + SPARE_BYTES

  /** Surface rotation for a sensor reading in degrees (0 is upright, growing clockwise as the phone turns left). */
  fun rotationFor(degrees: Int): Int = when (degrees) {
    in 45..134 -> android.view.Surface.ROTATION_270
    in 135..224 -> android.view.Surface.ROTATION_180
    in 225..314 -> android.view.Surface.ROTATION_90
    else -> android.view.Surface.ROTATION_0
  }

  /** "25 MB" style text for the refusal message. */
  fun megabytes(bytes: Long): String =
    if (bytes >= 1024 * 1024) "${bytes / (1024 * 1024)} MB" else "${maxOf(1L, (bytes + 1023) / 1024)} KB"

  /** A finished recording is kept when it has any content and it ended in one of the ways that leave a playable file. */
  fun keep(error: Int, length: Long): Boolean = length > 0 && when (error) {
    VideoRecordEvent.Finalize.ERROR_NONE,
    VideoRecordEvent.Finalize.ERROR_FILE_SIZE_LIMIT_REACHED,
    VideoRecordEvent.Finalize.ERROR_DURATION_LIMIT_REACHED,
    VideoRecordEvent.Finalize.ERROR_INSUFFICIENT_STORAGE,
    VideoRecordEvent.Finalize.ERROR_SOURCE_INACTIVE,
    -> true
    else -> false
  }
}

/**
 * The video recorder for a form's video question: Record, Stop, a list of the clips taken for the question with Play and
 * Delete, and Done. Clips are MP4 with H.264 video (720p when the camera can) and AAC sound, saved in app-private
 * storage the moment they stop. Leaving in any way (Back, another app, the screen locking, a rotation) stops the
 * recording and keeps what was recorded. Without the microphone permission the clip has no sound and the person is told.
 */
@Composable
fun VideoRecorderScreen(
  target: PhotoTarget,
  account: AccountScope,
  store: BlobStore,
  results: PhotoResultHolder,
  onDone: () -> Unit,
  modifier: Modifier = Modifier,
  maxSeconds: Int? = null,
  /** The question's own cap on one clip, when it sets one. */
  maxBytes: Long? = null,
  saveScope: CoroutineScope = ShotSaveScope,
  late: AudioLateSink = AudioLateSink { _, _ -> false },
) {
  val context = LocalContext.current
  val appContext = remember(context) { context.applicationContext }
  val lifecycleOwner = LocalLifecycleOwner.current
  val saver = remember(store) { MediaSaver(store) }
  val limitSeconds = remember(maxSeconds) { VideoLimits.seconds(maxSeconds) }
  val sizeCap = VideoLimits.capFor(maxBytes)
  val sizeLimit = VideoLimits.limitFor(maxBytes)

  var cameraGranted by remember {
    mutableStateOf(ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED)
  }
  var micGranted by remember {
    mutableStateOf(ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
  }
  var micAsked by remember { mutableStateOf(false) }
  val askMic = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { micGranted = it; micAsked = true }
  val askCamera = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {
    cameraGranted = it
    if (it && !micGranted) askMic.launch(Manifest.permission.RECORD_AUDIO)
  }
  // The microphone is asked once, after the camera: a refusal records without sound.
  LaunchedEffect(cameraGranted) {
    if (cameraGranted && !micGranted && !micAsked) {
      micAsked = true
      askMic.launch(Manifest.permission.RECORD_AUDIO)
    }
  }

  val ids = results.photos.collectAsStateWithLifecycle().value[target.questionKey].orEmpty()
  val rows by remember(ids) { store.observe(ids) }.collectAsStateWithLifecycle(initialValue = emptyList())
  val clips = remember(rows, ids) { ids.mapNotNull { id -> rows.firstOrNull { it.id == id } } }

  val full = target.maxPhotos?.let { clips.size >= it } == true
  var videoCapture by remember { mutableStateOf<VideoCapture<Recorder>?>(null) }
  var provider by remember { mutableStateOf<ProcessCameraProvider?>(null) }
  var active by remember { mutableStateOf<Recording?>(null) }
  var seconds by remember { mutableIntStateOf(0) }
  var problem by remember { mutableStateOf<Int?>(null) }
  var playing by remember { mutableStateOf<String?>(null) }
  var tooBigAt by remember { mutableStateOf(sizeCap) }
  // Asked first: replacing the earlier clip (a full question), and deleting one.
  var askRetake by remember { mutableStateOf(false) }
  // A clip already stored on the record fills the question: it must be removed first, or the portal refuses the record.
  // Over the limit (a recovered or web-added clip made it so): nothing is deleted for the person, who removes one first.
  val over = target.maxPhotos?.let { clips.size > it } == true
  val blocked = target.maxPhotos == 0 || over
  var askDelete by remember { mutableStateOf<String?>(null) }
  val currentClips by rememberUpdatedState(clips)
  val previewView = remember {
    PreviewView(context).apply {
      implementationMode = PreviewView.ImplementationMode.COMPATIBLE
      scaleType = PreviewView.ScaleType.FIT_CENTER
    }
  }

  LaunchedEffect(cameraGranted) {
    if (!cameraGranted) return@LaunchedEffect
    try {
      val cameras = awaitCameraProvider(context)
      val preview = Preview.Builder().build().also { it.surfaceProvider = previewView.surfaceProvider }
      val recorder = Recorder.Builder()
        .setQualitySelector(QualitySelector.from(Quality.HD, FallbackStrategy.lowerQualityOrHigherThan(Quality.SD)))
        .setTargetVideoEncodingBitRate(VideoLimits.VIDEO_BITRATE)
        .build()
      val capture = VideoCapture.withOutput(recorder)
      val selector = if (cameras.hasCamera(CameraSelector.DEFAULT_BACK_CAMERA)) CameraSelector.DEFAULT_BACK_CAMERA else CameraSelector.DEFAULT_FRONT_CAMERA
      cameras.unbindAll()
      cameras.bindToLifecycle(lifecycleOwner, selector, preview, capture)
      provider = cameras
      videoCapture = capture
      problem = null
    } catch (t: Throwable) {
      problem = R.string.video_unavailable
    }
  }
  // The clip is turned the way the phone is held, read from the sensor: with auto-rotate off the screen stays upright
  // while the phone is on its side. Set only between recordings; a running one keeps the way it began.
  DisposableEffect(context) {
    val listener = object : android.view.OrientationEventListener(context) {
      override fun onOrientationChanged(degrees: Int) {
        if (degrees == ORIENTATION_UNKNOWN || active != null) return
        videoCapture?.targetRotation = VideoLimits.rotationFor(degrees)
      }
    }
    if (listener.canDetectOrientation()) listener.enable()
    onDispose { listener.disable() }
  }

  fun finished(r: VideoTake, event: VideoRecordEvent.Finalize) {
    val length = r.file.length()
    if (!VideoLimits.keep(event.error, length)) {
      r.file.delete()
      results.shotEnded(target.recordKey, r.shot)
      problem = R.string.video_save_failed
      return
    }
    saveScope.launch {
      var added = true
      try {
        if (length > sizeCap) {
          r.file.delete()
          problem = R.string.video_too_big; tooBigAt = sizeCap
          added = false
        } else {
          val row = saver.register(r.id, r.file, target, account, "video/mp4", r.fileName, r.startedAt)
          added = AudioDelivery.deliver(results, r.shot, target, row.id, late = late)
          // A retake (the question holds one clip): the earlier one goes only now that the new one is saved.
          val max = target.maxPhotos
          if (added && max != null) {
            val held = currentClips.map { it.id }.filter { it != row.id }
            val surplus = (held.size + 1 - max).coerceAtLeast(0)
            for (old in held.take(surplus)) {
              store.delete(old)
              results.remove(target.questionKey, old)
            }
          }
        }
      } catch (t: Throwable) {
        problem = R.string.video_save_failed
        added = false
      } finally {
        results.shotEnded(target.recordKey, r.shot)
      }
      if (!added) android.widget.Toast.makeText(appContext, R.string.video_not_added, android.widget.Toast.LENGTH_LONG).show()
    }
  }

  fun stop() {
    val rec = active ?: return
    active = null
    // The finish event keeps the file and saves it; the recorder writes the last bytes first.
    rec.stop()
  }

  fun start() {
    val capture = videoCapture ?: return
    problem = null
    val id = UUID.randomUUID().toString()
    val file = store.newFile(account, id, "mp4")
    // Room for a whole clip, so a full phone never ends a recording halfway.
    val free = try { StatFs((file.parentFile ?: appContext.filesDir).absolutePath).availableBytes } catch (t: Throwable) { 0L }
    if (!VideoLimits.hasRoom(free, limitSeconds, sizeLimit)) {
      problem = R.string.video_no_space
      return
    }
    val startedAt = Instant.now()
    val options = FileOutputOptions.Builder(file)
      .setFileSizeLimit(sizeLimit)
      .setDurationLimitMillis(limitSeconds * 1000L)
      .build()
    val shot = results.shotStarted(target.recordKey)
    val r = VideoTake(id, file, "video-${FILE_TIME.format(startedAt)}-${id.take(4)}.mp4", startedAt, shot)
    try {
      var pending = capture.output.prepareRecording(context, options)
      if (micGranted) pending = pending.withAudioEnabled()
      active = pending.start(ContextCompat.getMainExecutor(context)) { event ->
        if (event is VideoRecordEvent.Finalize) {
          active = null
          finished(r, event)
        }
      }
      seconds = 0
    } catch (t: Throwable) {
      file.delete()
      results.shotEnded(target.recordKey, shot)
      problem = R.string.video_unavailable
    }
  }

  LaunchedEffect(active) {
    if (active == null) return@LaunchedEffect
    while (true) {
      delay(1000)
      seconds += 1
    }
  }

  // Another app, the screen locking, a call: the recording stops and keeps what it has.
  DisposableEffect(lifecycleOwner) {
    val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_PAUSE) stop() }
    lifecycleOwner.lifecycle.addObserver(observer)
    onDispose {
      lifecycleOwner.lifecycle.removeObserver(observer)
      stop()
      provider?.unbindAll()
      videoCapture = null
    }
  }
  BackHandler(enabled = active != null) { stop() }

  fun delete(id: String) {
    saveScope.launch {
      store.delete(id)
      results.remove(target.questionKey, id)
    }
  }

  Column(modifier.fillMaxSize().padding(16.dp).testTag("screen.video"), verticalArrangement = Arrangement.spacedBy(12.dp)) {
    if (!cameraGranted) {
      Text(stringResource(R.string.video_permission_body))
      Button(onClick = { askCamera.launch(Manifest.permission.CAMERA) }, modifier = Modifier.testTag("video.permission.allow")) {
        Text(stringResource(R.string.video_permission_allow))
      }
    } else {
      Box(Modifier.fillMaxWidth().height(260.dp)) {
        AndroidView(factory = { previewView.apply { layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT) } }, modifier = Modifier.fillMaxSize())
      }
      Text(
        if (active != null) stringResource(R.string.video_recording, seconds, limitSeconds) else stringResource(R.string.video_ready, limitSeconds),
        modifier = Modifier.testTag("video.status"),
      )
      if (!micGranted && micAsked) Text(stringResource(R.string.video_no_sound), modifier = Modifier.testTag("video.nosound"))
      Button(
        onClick = { if (active != null) stop() else if (full) askRetake = true else start() },
        enabled = videoCapture != null && (active != null || !blocked),
        modifier = Modifier.fillMaxWidth().testTag("video.toggle"),
      ) { Text(stringResource(if (active != null) R.string.video_stop else if (full) R.string.video_retake else R.string.video_record)) }
    }
    if (blocked) Text(stringResource(if (over) R.string.video_over_limit else R.string.video_full_stored), modifier = Modifier.testTag("video.full"))
    problem?.let { id ->
      val text = if (id == R.string.video_too_big) stringResource(id, VideoLimits.megabytes(tooBigAt)) else stringResource(id)
      Text(text, modifier = Modifier.testTag("video.problem"))
    }
    for ((i, clip) in clips.withIndex()) {
      Row(
        Modifier.fillMaxWidth().testTag("video.clip.$i"),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
      ) {
        ClipFrame(clip.filePath)
        Text(clip.fileName, modifier = Modifier.weight(1f))
        TextButton(onClick = { playing = clip.filePath }, modifier = Modifier.testTag("video.play.$i")) { Text(stringResource(R.string.video_play)) }
        TextButton(onClick = { askDelete = clip.id }, modifier = Modifier.testTag("video.delete.$i")) { Text(stringResource(R.string.camera_delete)) }
      }
    }
    OutlinedButton(onClick = { stop(); onDone() }, modifier = Modifier.testTag("video.done")) {
      Text(stringResource(R.string.camera_done))
    }
  }

  if (askRetake) {
    AlertDialog(
      onDismissRequest = { askRetake = false },
      title = { Text(stringResource(R.string.video_retake_title)) },
      text = { Text(stringResource(R.string.video_retake_body)) },
      confirmButton = { TextButton(onClick = { askRetake = false; start() }, modifier = Modifier.testTag("video.retake.yes")) { Text(stringResource(R.string.video_retake)) } },
      dismissButton = { TextButton(onClick = { askRetake = false }) { Text(stringResource(R.string.video_keep)) } },
    )
  }
  askDelete?.let { id ->
    AlertDialog(
      onDismissRequest = { askDelete = null },
      title = { Text(stringResource(R.string.video_delete_title)) },
      text = { Text(stringResource(R.string.video_delete_body)) },
      confirmButton = { TextButton(onClick = { askDelete = null; delete(id) }, modifier = Modifier.testTag("video.delete.yes")) { Text(stringResource(R.string.camera_delete)) } },
      dismissButton = { TextButton(onClick = { askDelete = null }, modifier = Modifier.testTag("video.delete.no")) { Text(stringResource(R.string.video_keep)) } },
    )
  }

  playing?.let { path ->
    Dialog(onDismissRequest = { playing = null }) {
      Column(Modifier.fillMaxWidth().padding(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        AndroidView(
          factory = { ctx ->
            VideoView(ctx).apply {
              setMediaController(MediaController(ctx).also { it.setAnchorView(this) })
              setVideoPath(path)
              setOnPreparedListener { start() }
            }
          },
          modifier = Modifier.fillMaxWidth().height(300.dp),
        )
        Button(onClick = { playing = null }, modifier = Modifier.testTag("video.play.close")) { Text(stringResource(R.string.video_close)) }
      }
    }
  }
}

/** A small still of the clip's first frame and its length, read once from the file. */
@Composable
private fun ClipFrame(path: String) {
  val facts by androidx.compose.runtime.produceState<Pair<android.graphics.Bitmap?, Long?>?>(null, path) {
    value = kotlinx.coroutines.withContext(kotlinx.coroutines.Dispatchers.IO) {
      val r = android.media.MediaMetadataRetriever()
      try {
        r.setDataSource(path)
        val ms = r.extractMetadata(android.media.MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull()
        val frame = r.getScaledFrameAtTime(0, android.media.MediaMetadataRetriever.OPTION_CLOSEST_SYNC, 160, 160)
        frame to ms
      } catch (t: Throwable) {
        null to null
      } finally {
        try { r.release() } catch (t: Throwable) {}
      }
    }
  }
  val (frame, ms) = facts ?: (null to null)
  frame?.let { androidx.compose.foundation.Image(it.asImageBitmap(), contentDescription = null, modifier = Modifier.height(48.dp)) }
  ms?.let { Text(stringResource(R.string.video_length, ((it + 500) / 1000).toInt().coerceAtLeast(1)), modifier = Modifier.padding(horizontal = 8.dp)) }
}

/** A recording in progress: its file and the shot that holds the form open until it is saved. */
private class VideoTake(val id: String, val file: File, val fileName: String, val startedAt: Instant, val shot: Long)

private val FILE_TIME: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss").withZone(ZoneOffset.UTC)
