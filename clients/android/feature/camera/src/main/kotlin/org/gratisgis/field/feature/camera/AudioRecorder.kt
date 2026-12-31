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
   * Where a stopped clip is saved. It must outlive this screen, and the form behind it: Done and Back close the screen
   * the instant they stop the recorder, and the form can be gone too (the record deleted, the person signed out), so
   * a clip saved on either's own scope would be dropped with it.
   */
  saveScope: CoroutineScope = ShotSaveScope,
  /** Where a clip goes when its record's form is no longer open (see [AudioLateSink]). Nowhere, by default. */
  late: AudioLateSink = AudioLateSink { _, _ -> false },
) {
  val context = LocalContext.current
  val appContext = remember(context) { context.applicationContext }
  val saver = remember(store) { MediaSaver(store) }
  var granted by remember {
    mutableStateOf(ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED)
  }
  val askPermission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted = it }
  val ids = results.photos.collectAsStateWithLifecycle().value[target.questionKey].orEmpty()
  val rows by remember(ids) { store.observe(ids) }.collectAsStateWithLifecycle(initialValue = emptyList())
  val clips = remember(rows, ids) { ids.mapNotNull { id -> rows.firstOrNull { it.id == id } } }

  // The question's count (and what the record already holds) is full: no more recordings until one is deleted.
  val full = target.maxPhotos?.let { clips.size >= it } == true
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
    // From the moment the clip stops until it is in the form or its draft, the form waits for it before it sends or leaves.
    val shot = results.shotStarted(target.recordKey)
    saveScope.launch {
      var added = true
      try {
        val row = saver.register(rec.id, rec.file, target, account, "audio/mp4", rec.fileName, rec.startedAt)
        added = AudioDelivery.deliver(results, shot, target, row.id, late = late)
      } catch (t: Throwable) {
        problem = R.string.audio_save_failed
        // The person is told even if this screen is gone (the Toast below).
        added = false
      } finally {
        results.shotEnded(target.recordKey, shot)
      }
      // Said even when this screen is gone: the person must not think the recording is in the record.
      if (!added) android.widget.Toast.makeText(appContext, R.string.audio_not_added, android.widget.Toast.LENGTH_LONG).show()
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
        enabled = recording != null || !full,
        modifier = Modifier.fillMaxWidth().testTag("audio.toggle"),
      ) { Text(stringResource(if (recording != null) R.string.audio_stop else R.string.audio_record)) }
    }
    if (full && recording == null) Text(stringResource(R.string.audio_limit_reached), modifier = Modifier.testTag("audio.full"))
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

/**
 * Where a finished clip goes when the form of the record it was recorded for is no longer open: into that record's
 * stored draft or kept edit, so reopening it shows the clip. Returns false when there is nowhere to put it; the sink
 * then removes the clip itself (or leaves it with its account, after a sign-out) and the person is told.
 */
fun interface AudioLateSink {
  suspend fun add(target: PhotoTarget, blobId: String): Boolean

  /** The clip's entry was removed from the open form of its record: the file goes (it is not kept anywhere). */
  suspend fun discard(blobId: String) {}
}

/** How long a clip waits for its record's closing form to finish its last write. */
private const val CLOSE_WAIT_MS = 15_000L

private const val STEP_NOT_OPEN = 0
private const val STEP_GONE = 1
private const val STEP_UNPROVEN = 2
private const val STEP_ADDED = 3

/** What happens to a clip once it is saved. Split out so it can be tested without a recorder. */
object AudioDelivery {
  /**
   * Into the form of the record the clip was recorded for if that form is open now (the same form, or the record
   * reopened meanwhile), otherwise through [late]. Never into another record's form: the holder is shared, and a
   * clip is only added when the open record is the one it started on.
   */
  suspend fun deliver(
    results: PhotoResultHolder, shot: Long, target: PhotoTarget, blobId: String, waitMs: Long = CLOSE_WAIT_MS, late: AudioLateSink,
  ): Boolean {
    val deadline = System.currentTimeMillis() + waitMs
    while (true) {
      // The open form says where the question is now (an entry before its own may have been removed since the recording
      // began). Resolving and adding are one step, so the form cannot change its entries in between.
      val step = results.locked {
        when (val path = results.resolve(target)) {
          ClipPath.Gone -> STEP_GONE
          // Nothing is decided about an entry that cannot be told apart from another one: the file stays, the person is told.
          ClipPath.Unproven -> STEP_UNPROVEN
          is ClipPath.At -> if (results.addIfOpen(shot, target.recordKey, path.questionKey, blobId)) STEP_ADDED else STEP_NOT_OPEN
        }
      }
      when (step) {
        STEP_GONE -> {
          late.discard(blobId)
          return false
        }
        STEP_UNPROVEN -> return false
        STEP_ADDED -> return true
      }
      // Nobody has the record open: its stored draft or kept edit takes the clip.
      val opening = results.openGeneration(target.recordKey) ?: break
      // An open form gave up on this clip and is closing: it finishes its last write first, so that write cannot undo
      // this one. When the time runs out nothing is written under an open form and nothing is deleted: the file stays.
      val left = deadline - System.currentTimeMillis()
      if (left <= 0 || !results.awaitOpeningChange(target.recordKey, opening, left)) return false
    }
    if (!late.add(target, blobId)) return false
    // The record's form may have been reopened (and read its stored state) while the clip was being written there:
    // it takes the clip too. The same id twice is a no-op.
    results.locked { (results.resolve(target) as? ClipPath.At)?.let { results.addIfOpen(shot, target.recordKey, it.questionKey, blobId) } }
    return true
  }
}
