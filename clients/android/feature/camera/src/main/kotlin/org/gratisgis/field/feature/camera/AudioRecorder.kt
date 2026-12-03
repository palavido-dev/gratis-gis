// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.MediaRecorder
import android.os.Build
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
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
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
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
 * The audio recorder for a form's audio question: Record, Stop, a list
 * of the clips taken for this question with Delete, and Done. A clip is
 * saved the moment it stops (AAC in an MPEG-4 container, app-private
 * storage), so leaving any way at all loses nothing already stopped.
 * The recording stops by itself at [maxSeconds] when the question
 * declares one.
 */
@Composable
fun AudioRecorderScreen(
  target: PhotoTarget,
  account: AccountScope,
  store: BlobStore,
  results: PhotoResultHolder,
  onDone: () -> Unit,
  modifier: Modifier = Modifier,
  maxSeconds: Int? = null,
  /**
   * Where a stopped clip is saved. It must outlive this screen: Done and
   * Back close the screen the instant they stop the recorder, and a clip
   * saved on this screen's own scope would be dropped with it.
   */
  saveScope: CoroutineScope,
) {
  val context = LocalContext.current
  val saver = remember(store) { MediaSaver(store) }
  var granted by remember {
    mutableStateOf(ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
  }
  val askPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted = it }
  val ids = results.photos.collectAsStateWithLifecycle().value[target.questionKey].orEmpty()
  val rows by remember(ids) { store.observe(ids) }.collectAsStateWithLifecycle(initialValue = emptyList())
  val clips = remember(rows, ids) { ids.mapNotNull { id -> rows.firstOrNull { it.id == id } } }

  var recorder by remember { mutableStateOf<MediaRecorder?>(null) }
  var recording by remember { mutableStateOf<Recording?>(null) }
  var seconds by remember { mutableIntStateOf(0) }
  var problem by remember { mutableStateOf<Int?>(null) }

  fun stop() {
    val r = recorder ?: return
    val rec = recording ?: return
    recorder = null
    recording = null
    val ok = try {
      r.stop()
      true
    } catch (t: RuntimeException) {
      // Stopped before any audio was written: there is no clip.
      false
    } finally {
      r.release()
    }
    if (!ok) {
      rec.file.delete()
      problem = R.string.audio_save_failed
      return
    }
    saveScope.launch {
      try {
        val row = saver.register(rec.id, rec.file, target, account, "audio/mp4", rec.fileName, rec.startedAt)
        results.add(target.questionKey, row.id)
      } catch (t: Throwable) {
        problem = R.string.audio_save_failed
      }
    }
  }

  fun start() {
    problem = null
    val id = UUID.randomUUID().toString()
    val file = store.newFile(account, id, "m4a")
    val startedAt = Instant.now()
    try {
      val r = newRecorder(context)
      r.setAudioSource(MediaRecorder.AudioSource.MIC)
      r.setOutputFormat(MediaRecorder.OutputFormat.MPEG_4)
      r.setAudioEncoder(MediaRecorder.AudioEncoder.AAC)
      r.setAudioEncodingBitRate(64_000)
      r.setAudioSamplingRate(44_100)
      r.setOutputFile(file.absolutePath)
      r.prepare()
      r.start()
      recorder = r
      recording = Recording(id, file, "audio-${FILE_TIME.format(startedAt)}-${id.take(4)}.m4a", startedAt)
      seconds = 0
    } catch (t: Throwable) {
      file.delete()
      problem = R.string.audio_unavailable
    }
  }

  // Count the seconds and stop at the question's cap.
  LaunchedEffect(recording) {
    if (recording == null) return@LaunchedEffect
    while (true) {
      delay(1000)
      seconds += 1
      if (maxSeconds != null && seconds >= maxSeconds) {
        stop()
        break
      }
    }
  }
  DisposableEffect(Unit) {
    onDispose {
      // Leaving while recording keeps what was said so far.
      if (recording != null) stop()
    }
  }

  fun delete(id: String) {
    saveScope.launch {
      store.delete(id)
      results.remove(target.questionKey, id)
    }
  }

  Column(modifier.fillMaxSize().padding(16.dp).testTag("screen.audio"), verticalArrangement = Arrangement.spacedBy(12.dp)) {
    if (!granted) {
      Text(stringResource(R.string.audio_permission_body))
      Button(onClick = { askPermission.launch(Manifest.permission.RECORD_AUDIO) }, modifier = Modifier.testTag("audio.permission.allow")) {
        Text(stringResource(R.string.audio_permission_allow))
      }
    } else {
      Text(
        if (recording != null) stringResource(R.string.audio_recording, seconds) else stringResource(R.string.audio_ready),
        modifier = Modifier.testTag("audio.status"),
      )
      Button(
        onClick = { if (recording != null) stop() else start() },
        modifier = Modifier.fillMaxWidth().testTag("audio.toggle"),
      ) { Text(stringResource(if (recording != null) R.string.audio_stop else R.string.audio_record)) }
    }
    problem?.let { Text(stringResource(it), modifier = Modifier.testTag("audio.problem")) }
    for ((i, clip) in clips.withIndex()) {
      Row(
        Modifier.fillMaxWidth().testTag("audio.clip.$i"),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
      ) {
        Text(clip.fileName, modifier = Modifier.weight(1f))
        TextButton(onClick = { delete(clip.id) }, modifier = Modifier.testTag("audio.delete.$i")) { Text(stringResource(R.string.camera_delete)) }
      }
    }
    OutlinedButton(onClick = { if (recording != null) stop(); onDone() }, modifier = Modifier.testTag("audio.done")) {
      Text(stringResource(R.string.camera_done))
    }
  }
}

private data class Recording(val id: String, val file: File, val fileName: String, val startedAt: Instant)

@Suppress("DEPRECATION")
private fun newRecorder(context: Context): MediaRecorder =
  if (Build.VERSION.SDK_INT >= 31) MediaRecorder(context) else MediaRecorder()

private val FILE_TIME: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyyMMdd-HHmmss").withZone(ZoneOffset.UTC)
