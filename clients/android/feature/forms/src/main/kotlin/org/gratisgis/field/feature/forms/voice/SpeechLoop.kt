// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer

/** What the recognizer returned for one stretch of speech: its guesses, best first. */
class Heard(val alternatives: List<String>, val confidences: List<Float>)

/**
 * Keeps the platform recognizer listening. It returns one stretch of speech per start, so every result or
 * error starts it again, quickly. Prefers the on-device recognizer (Android 13 and later) so it works with no
 * signal, and tells it the form's own words as hints.
 */
class SpeechLoop(
  private val context: Context,
  private val hints: List<String>,
  private val onHeard: (Heard) -> Unit,
  private val onStatus: (SpeechStatus) -> Unit,
) {
  private val main = Handler(Looper.getMainLooper())
  private var recognizer: SpeechRecognizer? = null
  private var running = false

  /** True while the phone is speaking: the microphone is closed so it cannot hear itself. */
  private var suspended = false
  private var failures = 0

  fun start(): Boolean {
    // Off, or on-device only on a phone that cannot do it: the microphone is never opened for speech.
    if (!VoicePolicy.allows(context) || !SpeechRecognizer.isRecognitionAvailable(context)) {
      onStatus(SpeechStatus.Unavailable)
      return false
    }
    running = true
    create()
    listen()
    return true
  }

  /** Close the microphone (the phone is about to speak). Anything heard until [resume] is dropped. */
  fun suspend() {
    if (!running) return
    suspended = true
    main.removeCallbacksAndMessages(null)
    recognizer?.cancel()
  }

  /** Listen again, a moment after the phone stopped speaking. */
  fun resume() {
    if (!running || !suspended) return
    suspended = false
    main.postDelayed({ listen() }, 300)
  }

  fun stop() {
    running = false
    suspended = false
    main.removeCallbacksAndMessages(null)
    recognizer?.destroy()
    recognizer = null
  }

  private fun create() {
    recognizer?.destroy()
    val onDevice = VoicePolicy.onDeviceAvailable(context)
    // With on-device only the network recognizer is never created, even if the on-device one went away since start().
    if (VoicePolicy.onDeviceOnly && !onDevice) {
      running = false
      onStatus(SpeechStatus.Unavailable)
      return
    }
    val r = if (onDevice) SpeechRecognizer.createOnDeviceSpeechRecognizer(context) else SpeechRecognizer.createSpeechRecognizer(context)
    r.setRecognitionListener(listener)
    recognizer = r
  }

  private fun intent(): Intent =
    Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
      putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
      putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
      putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 5)
      putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, false)
      putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
      putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1200L)
      putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 900L)
      if (Build.VERSION.SDK_INT >= 33) putStringArrayListExtra(RecognizerIntent.EXTRA_BIASING_STRINGS, ArrayList(hints))
    }

  private fun listen() {
    if (!running || suspended) return
    // The policy can change while a session is open (a refresh online): stop listening as soon as it says no.
    if (!VoicePolicy.allows(context)) {
      stop()
      onStatus(SpeechStatus.Unavailable)
      return
    }
    try {
      recognizer?.startListening(intent())
    } catch (e: Exception) {
      main.postDelayed({ if (running) { create(); listen() } }, 1500)
    }
  }

  private fun again(delayMs: Long) {
    if (running && !suspended) main.postDelayed({ listen() }, delayMs)
  }

  private val listener = object : RecognitionListener {
    override fun onReadyForSpeech(params: Bundle?) = onStatus(SpeechStatus.Listening)
    override fun onBeginningOfSpeech() = onStatus(SpeechStatus.Hearing)
    override fun onRmsChanged(rmsdB: Float) = Unit
    override fun onBufferReceived(buffer: ByteArray?) = Unit
    override fun onEndOfSpeech() = onStatus(SpeechStatus.Working)
    override fun onPartialResults(partialResults: Bundle?) = Unit
    override fun onEvent(eventType: Int, params: Bundle?) = Unit

    override fun onResults(results: Bundle?) {
      if (suspended) return
      failures = 0
      val texts = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION).orEmpty()
      val conf = results?.getFloatArray(SpeechRecognizer.CONFIDENCE_SCORES)?.toList().orEmpty()
      if (texts.isNotEmpty()) onHeard(Heard(texts, conf))
      again(80)
    }

    override fun onError(error: Int) {
      if (suspended) return
      when (error) {
        SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> { failures = 0; again(60) }
        SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> again(900)
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> {
          running = false
          onStatus(SpeechStatus.NoPermission)
        }
        // 12 and 13: the offline language pack for this language is not installed.
        12, 13 -> {
          running = false
          onStatus(SpeechStatus.NoLanguagePack)
        }
        // 3 and 5: the microphone was taken away (the app went to the background, or a call came in). Not a
        // network problem, so it never ends in "needs a signal"; listening is tried again until the phone gives it back.
        SpeechRecognizer.ERROR_AUDIO, SpeechRecognizer.ERROR_CLIENT ->
          main.postDelayed({ if (running && !suspended) { create(); listen() } }, 1500)
        else -> {
          // Network and service errors: with no signal and no offline pack this would go on forever, saying "listening".
          failures++
          if (failures >= 3) {
            running = false
            onStatus(SpeechStatus.NeedsSignal)
          } else {
            main.postDelayed({ if (running && !suspended) { create(); listen() } }, 700)
          }
        }
      }
    }
  }
}

enum class SpeechStatus { Listening, Hearing, Working, Unavailable, NoPermission, NoLanguagePack, NeedsSignal }
