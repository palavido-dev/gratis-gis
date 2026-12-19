// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import android.content.Context
import android.media.AudioManager
import android.media.ToneGenerator
import android.speech.tts.TextToSpeech

/**
 * What the person hears: a short tone for each result, so it works where speech is hard to hear, and an
 * optional spoken read-back ("cover, 40") through the phone's text-to-speech.
 */
class VoiceFeedback(context: Context, var speakBack: Boolean) {
  private var tone: ToneGenerator? = runCatching { ToneGenerator(AudioManager.STREAM_MUSIC, 85) }.getOrNull()
  private var ready = false
  private var tts: TextToSpeech? = TextToSpeech(context.applicationContext) { status -> ready = status == TextToSpeech.SUCCESS }

  fun play(result: VoiceResult) {
    val t = tone
    when (result.cue) {
      Cue.ANSWER -> t?.startTone(ToneGenerator.TONE_PROP_BEEP, 150)
      Cue.ANSWER_CHECK -> t?.startTone(ToneGenerator.TONE_PROP_BEEP2, 250)
      Cue.UNDO -> t?.startTone(ToneGenerator.TONE_PROP_NACK, 200)
      Cue.REJECTED -> t?.startTone(ToneGenerator.TONE_SUP_ERROR, 300)
      Cue.PAUSED, Cue.RESUMED, Cue.DONE -> t?.startTone(ToneGenerator.TONE_PROP_PROMPT, 200)
      Cue.NONE -> Unit
    }
    val text = result.speak
    // A rejection is always spoken, even with read-back off: the person must know to say it again.
    if (text != null && ready && (speakBack || result.cue == Cue.REJECTED)) {
      tts?.speak(text, TextToSpeech.QUEUE_FLUSH, null, "voice")
    }
  }

  fun release() {
    tone?.release()
    tone = null
    tts?.shutdown()
    tts = null
  }
}
