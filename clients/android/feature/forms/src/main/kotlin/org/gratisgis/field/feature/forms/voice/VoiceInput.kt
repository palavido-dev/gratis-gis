// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import android.Manifest
import android.content.pm.PackageManager
import android.speech.SpeechRecognizer
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonPrimitive
import org.gratisgis.field.feature.forms.FormSnapshot
import org.gratisgis.field.feature.forms.R
import org.gratisgis.field.feature.forms.model.FormModel
import java.util.Locale

/** What the voice strip on a form shows. */
@Stable
class VoiceInputState internal constructor(private val toggle: () -> Unit) {
  var active by mutableStateOf(false)
    internal set
  var status by mutableStateOf<SpeechStatus?>(null)
    internal set
  /** "Done" was said and the save was started; the next error from the form is spoken. */
  internal var awaitingSave by mutableStateOf(false)

  /** The last few things heard and what was done with them, newest first. */
  val lines = mutableStateListOf<String>()

  fun toggle() = toggle.invoke()
}

/**
 * Voice answers for the open form: the mic starts a recognizer, what is said fills the same form on screen
 * through [onAnswer], so the person sees each value land and can correct it by hand. Null when there is nothing
 * to say (no voiceable questions), the phone has no recognizer, or the phone's language is not English (the
 * number words are English only for now).
 */
@Composable
fun rememberVoiceInput(
  model: FormModel?,
  snapshot: FormSnapshot,
  onAnswer: (path: String, value: JsonElement?, raw: String?) -> Unit,
  /** The screen's message above the buttons (for example "location required"), shown when a save is refused. */
  message: String?,
  /**
   * Start the save. [saved] must be called once it has worked (the form then closes). Voice says "saved" only
   * from there, never when "done" is merely heard.
   */
  onDone: (saved: () -> Unit) -> Unit,
): VoiceInputState? {
  val context = LocalContext.current
  val vocab = remember(model) { model?.let { VoiceVocabulary.from(it) } ?: VoiceVocabulary.EMPTY }
  val controller = remember(vocab) { VoiceFormController(vocab) }
  val latestSnapshot by rememberUpdatedState(snapshot)
  val latestAnswer by rememberUpdatedState(onAnswer)
  val latestDone by rememberUpdatedState(onDone)
  val loopHolder = remember { arrayOfNulls<SpeechLoop>(1) }
  // The microphone is closed while the phone speaks, so a spoken rejection is never heard as new speech.
  val feedback = remember {
    VoiceFeedback(context) { speaking -> if (speaking) loopHolder[0]?.suspend() else loopHolder[0]?.resume() }
  }
  lateinit var state: VoiceInputState

  fun stopLoop() {
    loopHolder[0]?.stop()
    loopHolder[0] = null
    state.active = false
    state.status = null
  }

  fun startLoop() {
    val loop = SpeechLoop(
      context = context,
      hints = vocab.hints,
      onHeard = { heard ->
        val snap = latestSnapshot
        val filled = snap.response.filter { (_, v) -> v !is JsonNull && !(v is JsonPrimitive && v.isString && v.content.isEmpty()) }.keys
        val ctx = if (snap.states.isEmpty()) ParseContext(filled) else ParseContext.from(filled, snap.states.values)
        val chosen = controller.choose(heard.alternatives, ctx)
        for (r in controller.handle(chosen.text, snap, ctx, chosen.fallback)) {
          for (w in r.writes) latestAnswer(w.path, w.value, null)
          if (r.writes.isNotEmpty()) state.awaitingSave = false
          feedback.play(r)
          state.lines.add(0, r.line)
          while (state.lines.size > 3) state.lines.removeAt(state.lines.size - 1)
          if (r.done) {
            state.awaitingSave = true
            latestDone { VoiceConfirmation.saved(context) }
          }
        }
      },
      onStatus = { s ->
        state.status = s
        if (s == SpeechStatus.Unavailable || s == SpeechStatus.NoPermission || s == SpeechStatus.NoLanguagePack || s == SpeechStatus.NeedsSignal) {
          loopHolder[0]?.stop()
          loopHolder[0] = null
          state.active = false
        }
      },
    )
    if (loop.start()) {
      loopHolder[0] = loop
      state.active = true
    }
  }

  val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
    if (granted) startLoop() else state.status = SpeechStatus.NoPermission
  }

  state = remember(controller) {
    VoiceInputState(
      toggle = {
        if (loopHolder[0] != null) {
          stopLoop()
        } else if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
          startLoop()
        } else {
          permission.launch(Manifest.permission.RECORD_AUDIO)
        }
      },
    )
  }

  // "Done" was said: if the form refuses the save (a required question is empty, no location), say what is missing.
  LaunchedEffect(snapshot, message) {
    if (!state.awaitingSave) return@LaunchedEffect
    val firstError = snapshot.errors.entries.firstOrNull()
    val text = when {
      firstError != null -> {
        val label = model?.find(firstError.key.substringBefore('[').substringBefore('.'))?.label ?: firstError.key
        "not saved, $label, ${firstError.value}"
      }
      message != null -> "not saved, $message"
      else -> null
    }
    if (text != null) {
      state.awaitingSave = false
      feedback.play(VoiceResult(emptyList(), Cue.REJECTED, text, text))
      state.lines.add(0, text)
    }
  }

  // Listening stops when the screen is left or the app goes to the background: the microphone is never open unseen.
  val lifecycle = LocalLifecycleOwner.current.lifecycle
  DisposableEffect(lifecycle, state) {
    val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) stopLoop() }
    lifecycle.addObserver(observer)
    onDispose {
      lifecycle.removeObserver(observer)
      stopLoop()
    }
  }
  DisposableEffect(feedback) { onDispose { feedback.release() } }

  val supported = vocab.fields.isNotEmpty() && Locale.getDefault().language == "en" && SpeechRecognizer.isRecognitionAvailable(context)
  return if (supported) state else null
}

/** The strip under the form's title: the mic button, the read-back switch, what was just heard. */
@Composable
fun VoiceBar(state: VoiceInputState, modifier: Modifier = Modifier) {
  Column(modifier.fillMaxWidth().padding(horizontal = 24.dp, vertical = 4.dp)) {
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalAlignment = Alignment.CenterVertically) {
      if (state.active) {
        Button(onClick = state::toggle, modifier = Modifier.heightIn(min = 48.dp).testTag("form.voice.toggle")) {
          Text(stringResource(R.string.voice_stop))
        }
      } else {
        OutlinedButton(onClick = state::toggle, modifier = Modifier.heightIn(min = 48.dp).testTag("form.voice.toggle")) {
          Text(stringResource(R.string.voice_start))
        }
      }
    }
    val status = state.status
    if (status != null) {
      Text(
        stringResource(
          when (status) {
            SpeechStatus.Listening -> R.string.voice_status_listening
            SpeechStatus.Hearing -> R.string.voice_status_hearing
            SpeechStatus.Working -> R.string.voice_status_working
            SpeechStatus.Unavailable -> R.string.voice_status_unavailable
            SpeechStatus.NoPermission -> R.string.voice_status_no_permission
            SpeechStatus.NoLanguagePack -> R.string.voice_status_no_language
            SpeechStatus.NeedsSignal -> R.string.voice_status_needs_signal
          },
        ),
        style = MaterialTheme.typography.bodySmall,
        modifier = Modifier.testTag("form.voice.status"),
      )
    }
    state.lines.forEach { Text(it, style = MaterialTheme.typography.bodyMedium) }
  }
}
