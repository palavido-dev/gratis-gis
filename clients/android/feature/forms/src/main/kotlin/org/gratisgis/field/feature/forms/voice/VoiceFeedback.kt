// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import android.content.Context
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Handler
import android.os.Looper
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener

/**
 * What the person hears: a short tone for each result, and a spoken sentence (through the phone's text to
 * speech) for what was guessed or rejected. While the phone speaks, [onSpeaking] is told, so the microphone can
 * be closed and never hears the phone's own voice.
 */
class VoiceFeedback(context: Context, private val onSpeaking: (Boolean) -> Unit) {
  private val main = Handler(Looper.getMainLooper())
  private var tone: ToneGenerator? = runCatching { ToneGenerator(AudioManager.STREAM_MUSIC, 85) }.getOrNull()
  private var ready = false
  private var pending = 0
  private val failsafe = Runnable { pending = 0; onSpeaking(false) }

  private var tts: TextToSpeech? = TextToSpeech(context.applicationContext) { status ->
    ready = status == TextToSpeech.SUCCESS
    if (ready) {
      tts?.setOnUtteranceProgressListener(
        object : UtteranceProgressListener() {
          override fun onStart(utteranceId: String?) = Unit
          override fun onDone(utteranceId: String?) = finished()
          @Deprecated("Deprecated in Java")
          override fun onError(utteranceId: String?) = finished()
        },
      )
    }
  }

  private fun finished() {
    main.post {
      if (pending > 0) pending--
      if (pending == 0) {
        main.removeCallbacks(failsafe)
        onSpeaking(false)
      }
    }
  }

  fun play(result: VoiceResult) {
    val t = tone
    when (result.cue) {
      Cue.ANSWER -> t?.startTone(ToneGenerator.TONE_PROP_BEEP, 150)
      Cue.ANSWER_CHECK -> t?.startTone(ToneGenerator.TONE_PROP_BEEP2, 250)
      Cue.UNDO -> t?.startTone(ToneGenerator.TONE_PROP_NACK, 200)
      Cue.REJECTED -> t?.startTone(ToneGenerator.TONE_SUP_ERROR, 300)
      Cue.PAUSED, Cue.RESUMED -> t?.startTone(ToneGenerator.TONE_PROP_PROMPT, 200)
      Cue.NONE -> Unit
    }
    speak(result.speak)
  }

  /** Speak [text] after what is already being said. Closes the microphone first. */
  fun speak(text: String?) {
    if (text.isNullOrBlank() || !ready) return
    pending++
    onSpeaking(true)
    // If the phone never reports the end, do not leave the microphone closed for good.
    main.removeCallbacks(failsafe)
    main.postDelayed(failsafe, 20_000)
    tts?.speak(text, TextToSpeech.QUEUE_ADD, null, "voice-${System.nanoTime()}")
  }

  fun release() {
    main.removeCallbacks(failsafe)
    tone?.release()
    tone = null
    tts?.shutdown()
    tts = null
  }
}

/** After a spoken "done": a tone and "saved", once the save really worked. Outlives the form that is closing. */
object VoiceConfirmation {
  fun saved(context: Context) {
    val app = context.applicationContext
    runCatching {
      val tone = ToneGenerator(AudioManager.STREAM_MUSIC, 85)
      tone.startTone(ToneGenerator.TONE_PROP_ACK, 300)
      Handler(Looper.getMainLooper()).postDelayed({ tone.release() }, 700)
    }
    var tts: TextToSpeech? = null
    tts = TextToSpeech(app) { status ->
      val engine = tts
      if (status == TextToSpeech.SUCCESS && engine != null) {
        engine.setOnUtteranceProgressListener(
          object : UtteranceProgressListener() {
            override fun onStart(utteranceId: String?) = Unit
            override fun onDone(utteranceId: String?) { engine.shutdown() }
            @Deprecated("Deprecated in Java")
            override fun onError(utteranceId: String?) { engine.shutdown() }
          },
        )
        engine.speak("saved", TextToSpeech.QUEUE_FLUSH, null, "saved")
      } else {
        engine?.shutdown()
      }
    }
  }
}
