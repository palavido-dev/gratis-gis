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
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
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
class VoiceInputState internal constructor(private val mic: VoiceMic, private val toggle: () -> Unit) {
  val active: Boolean get() = mic.active
  val status: SpeechStatus? get() = mic.status

  /** The last few things heard and what was done with them, newest first. */
  val lines: List<String> get() = mic.lines

  /** What is being said right now (screen only, never stored or logged), or null. */
  val partial: String? get() = mic.partial

  fun toggle() = toggle.invoke()
}

/** A microphone for the map's hands-free session, kept for as long as the screen that holds it. */
@Composable
fun rememberVoiceMic(): VoiceMic {
  val context = LocalContext.current
  val mic = remember { VoiceMic(context) }
  DisposableEffect(mic) { onDispose { mic.release() } }
  return mic
}

/**
 * Voice answers for the open form: the mic starts a recognizer, what is said fills the same form on screen
 * through [onAnswer], so the person sees each value land and can correct it by hand. Null when there is nothing
 * to say (no voiceable questions), the phone has no recognizer, or the phone's language is not English (the
 * number words are English only for now).
 *
 * With a [session] the microphone is the map's hands-free one: this form only takes over what is heard while it
 * is open, and listening carries on when it closes. Without one the form has its own and stops it when left.
 */
@Composable
fun rememberVoiceInput(
  model: FormModel?,
  snapshot: FormSnapshot,
  onAnswer: (path: String, value: JsonElement?, raw: String?) -> Unit,
  /**
   * Start the save. [saved] must be called once it has worked (the form then closes). Voice says "saved" only
   * from there, never when "done" is merely heard. [refused] must be called on every refused save (errors on the
   * form, or the screen's message), every time, so a repeated "done" is answered as well.
   */
  onDone: (saved: () -> Unit, refused: (errors: Map<String, String>, message: String?) -> Unit) -> Unit,
  session: VoiceMic? = null,
  /** A hands-free session: "point" saves this record and then calls this, so the map can start the next one. */
  onNextPoint: (() -> Unit)? = null,
): VoiceInputState? {
  val context = LocalContext.current
  val vocab = remember(model) { model?.let { VoiceVocabulary.from(it) } ?: VoiceVocabulary.EMPTY }
  val controller = remember(vocab, session != null) { VoiceFormController(vocab, pointStartsNext = session != null) }
  val latestSnapshot by rememberUpdatedState(snapshot)
  val latestAnswer by rememberUpdatedState(onAnswer)
  val latestDone by rememberUpdatedState(onDone)
  val latestModel by rememberUpdatedState(model)
  val latestNext by rememberUpdatedState(onNextPoint)
  val own = session == null
  val mic = session ?: remember { VoiceMic(context) }
  if (own) DisposableEffect(mic) { onDispose { mic.release() } }
  val feedback = mic.feedback

  // This form is in front: what is heard is for it, and it knows the words to listen for.
  val process = remember(mic, controller) {
    { heard: Heard ->
      val snap = latestSnapshot
      val filled = snap.response.filter { (_, v) -> v !is JsonNull && !(v is JsonPrimitive && v.isString && v.content.isEmpty()) }.keys
      val ctx = if (snap.states.isEmpty()) ParseContext(filled) else ParseContext.from(filled, snap.states.values)
      val chosen = controller.choose(heard.alternatives, ctx)
      val results = controller.handle(chosen.text, snap, ctx, chosen.fallback)
      mic.paused = controller.paused
      for (r in results) {
        for (w in r.writes) latestAnswer(w.path, w.value, null)
        // With the app off screen the person cannot see the form, so every answer is read aloud, not only guesses.
        feedback.play(if (!mic.appVisible && r.writes.isNotEmpty() && r.speak == null) r.copy(speak = r.line) else r)
        mic.addLine(r.line)
        if (r.done) {
          // What followed "point" is for the next record's form.
          if (r.next) mic.carry = r.carry
          latestDone({
            if (session != null) feedback.speak("saved") else VoiceConfirmation.saved(context)
            if (r.next) latestNext?.invoke()
          }) { errors, message ->
            if (r.next) mic.carry = null
            val text = VoiceFormController.notSaved(latestModel, errors, message)
            feedback.play(VoiceResult(emptyList(), Cue.REJECTED, text, text))
            mic.addLine(text)
          }
        }
      }
    }
  }
  DisposableEffect(mic, controller) {
    mic.setHints(vocab.hints)
    controller.paused = mic.paused
    mic.handler = process
    onDispose { if (mic.handler === process) mic.handler = null }
  }
  // Words said right after "point" were carried from the last record: they are for this one, once its form is up.
  LaunchedEffect(mic, controller, vocab.fields.isNotEmpty()) {
    if (vocab.fields.isNotEmpty()) {
      mic.carried.takeForForm()?.let { process(Heard(listOf(it), emptyList())) }
    }
  }

  val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
    if (granted) mic.start() else mic.status = SpeechStatus.NoPermission
  }

  val state = remember(mic) {
    VoiceInputState(
      mic = mic,
      toggle = {
        if (mic.active) {
          mic.stop()
        } else if (ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
          mic.start()
        } else {
          permission.launch(Manifest.permission.RECORD_AUDIO)
        }
      },
    )
  }

  // A form's own microphone stops when the screen is left or the app goes to the background: it is never open
  // unseen. The map's hands-free session is the one that listens on with the screen locked.
  if (own) {
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(lifecycle, mic) {
      val observer = LifecycleEventObserver { _, event -> if (event == Lifecycle.Event.ON_STOP) mic.stop() }
      lifecycle.addObserver(observer)
      onDispose { lifecycle.removeObserver(observer) }
    }
  }

  val supported = vocab.fields.isNotEmpty() && VoiceSupport.available(context)
  return if (supported) state else null
}

/** Where voice works: an English phone with a speech recognizer. */
object VoiceSupport {
  fun available(context: android.content.Context): Boolean =
    Locale.getDefault().language == "en" && VoicePolicy.allows(context) && SpeechRecognizer.isRecognitionAvailable(context)
}

/**
 * What the portal and the organization's device management allow for voice capture. The app sets this whenever the
 * policy is read (see FieldPolicy in :core:network); the defaults are today's behaviour.
 *
 * - Off: voice capture is not offered anywhere and the microphone is never opened for speech.
 * - On-device only: speech is recognised by the phone's own recognizer. Android can otherwise hand audio to Google's
 *   network recognizer, so when the phone has no on-device recognizer (Android 13 or later, with the language pack)
 *   voice is simply not offered.
 */
object VoicePolicy {
  @Volatile var allowed: Boolean = true
  @Volatile var onDeviceOnly: Boolean = false

  /** True when this phone can recognise speech without sending audio away. Needs Android 13 and a language pack. */
  fun onDeviceAvailable(context: android.content.Context): Boolean =
    android.os.Build.VERSION.SDK_INT >= 33 && SpeechRecognizer.isOnDeviceRecognitionAvailable(context)

  /** Whether voice may be offered on this phone under the current policy. */
  fun allows(context: android.content.Context): Boolean = allowed && (!onDeviceOnly || onDeviceAvailable(context))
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
    state.partial?.let { Text("\u201C$it\u201D", style = MaterialTheme.typography.bodyMedium, modifier = Modifier.testTag("form.voice.heard")) }
    state.lines.forEach { Text(it, style = MaterialTheme.typography.bodyMedium) }
  }
}
