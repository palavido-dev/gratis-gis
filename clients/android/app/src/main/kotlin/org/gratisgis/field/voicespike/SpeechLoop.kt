// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.voicespike

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer

// THROWAWAY SPIKE. Keeps the platform recognizer listening: it only returns one utterance per start, so every
// result or error restarts it. The time between an utterance ending and the next start is the window in which
// speech can be lost, so it is measured and shown in the log.

data class Heard(
  val atMs: Long,
  val alternatives: List<String>,
  val confidences: List<Float>,
)

class SpeechLoop(
  private val context: Context,
  private val onHeard: (Heard) -> Unit,
  private val onStatus: (String) -> Unit,
) {
  private val main = Handler(Looper.getMainLooper())
  private var recognizer: SpeechRecognizer? = null
  private var running = false
  private var endedAtMs = 0L

  var engineKind = "none"
    private set
  var restarts = 0
    private set
  var noMatchCount = 0
    private set
  var errorCount = 0
    private set
  var maxRestartGapMs = 0L
    private set
  var totalRestartGapMs = 0L
    private set
  val errors = mutableMapOf<Int, Int>()

  fun start(): Boolean {
    if (!SpeechRecognizer.isRecognitionAvailable(context)) {
      onStatus("No speech recognizer on this phone")
      return false
    }
    running = true
    create()
    listen()
    return true
  }

  fun stop() {
    running = false
    main.removeCallbacksAndMessages(null)
    recognizer?.destroy()
    recognizer = null
    onStatus("Stopped")
  }

  private fun create() {
    recognizer?.destroy()
    val onDevice = Build.VERSION.SDK_INT >= 33 && SpeechRecognizer.isOnDeviceRecognitionAvailable(context)
    engineKind = if (onDevice) "on-device (API 33)" else "standard service, offline preferred"
    val r = if (onDevice) {
      SpeechRecognizer.createOnDeviceSpeechRecognizer(context)
    } else {
      SpeechRecognizer.createSpeechRecognizer(context)
    }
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
      if (Build.VERSION.SDK_INT >= 33) {
        putStringArrayListExtra(RecognizerIntent.EXTRA_BIASING_STRINGS, ArrayList(SampleCollection.biasing))
      }
    }

  private fun listen() {
    if (!running) return
    if (endedAtMs > 0) {
      val gap = System.currentTimeMillis() - endedAtMs
      totalRestartGapMs += gap
      if (gap > maxRestartGapMs) maxRestartGapMs = gap
    }
    restarts++
    try {
      recognizer?.startListening(intent())
    } catch (e: Exception) {
      onStatus("Could not start: ${e.message}")
      main.postDelayed({ create(); listen() }, 1500)
    }
  }

  private fun again(delayMs: Long) {
    if (!running) return
    endedAtMs = System.currentTimeMillis()
    main.postDelayed({ listen() }, delayMs)
  }

  private val listener = object : RecognitionListener {
    override fun onReadyForSpeech(params: Bundle?) = onStatus("Listening")
    override fun onBeginningOfSpeech() = onStatus("Hearing you")
    override fun onRmsChanged(rmsdB: Float) = Unit
    override fun onBufferReceived(buffer: ByteArray?) = Unit
    override fun onEndOfSpeech() = onStatus("Working it out")
    override fun onPartialResults(partialResults: Bundle?) = Unit
    override fun onEvent(eventType: Int, params: Bundle?) = Unit

    override fun onResults(results: Bundle?) {
      val texts = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION).orEmpty()
      val conf = results?.getFloatArray(SpeechRecognizer.CONFIDENCE_SCORES)?.toList().orEmpty()
      if (texts.isNotEmpty()) onHeard(Heard(System.currentTimeMillis(), texts, conf))
      again(80)
    }

    override fun onError(error: Int) {
      errors[error] = (errors[error] ?: 0) + 1
      when (error) {
        SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> {
          noMatchCount++
          again(60)
        }
        SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> again(900)
        SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> {
          running = false
          onStatus("Microphone permission missing")
        }
        12, 13 -> { // language not supported / unavailable: the offline language pack is not installed
          errorCount++
          running = false
          onStatus("Offline speech pack for this language is missing (error $error). Install it in Google app settings.")
        }
        else -> {
          errorCount++
          onStatus("Recognizer error $error, restarting")
          main.postDelayed({ create(); listen() }, 700)
        }
      }
    }
  }
}
