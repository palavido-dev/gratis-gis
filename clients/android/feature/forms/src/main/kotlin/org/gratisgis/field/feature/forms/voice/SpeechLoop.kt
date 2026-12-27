// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.util.Log
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer

/** What the recognizer returned for one stretch of speech: its guesses, best first. */
class Heard(val alternatives: List<String>, val confidences: List<Float>)

/**
 * Keeps the platform recognizer listening. Prefers the on-device recognizer (Android 13 and later) so it works with
 * no signal, and tells it the form's own words as hints.
 *
 * On Android 13 and later with the on-device recognizer it asks for one segmented session: the recognizer stays
 * open and returns each phrase as it ends, so no word falls in a restart gap. Anywhere else (older Android, or a
 * recognizer that ignores the option) it returns one stretch of speech per start and every result or error starts
 * it again, quickly.
 *
 * [hints] is read each time listening starts, so a change of hints never rebuilds the recognizer; [refresh] applies
 * a change at once. [onPartial] is told what is being said while it is said: for the screen only, never acted on.
 *
 * How long the microphone is closed between phrases is logged (times and reasons only, never any words), so a test
 * on a phone shows whether listening has gaps.
 */
class SpeechLoop(
  private val context: Context,
  private val hints: () -> List<String>,
  private val onHeard: (Heard) -> Unit,
  private val onStatus: (SpeechStatus) -> Unit,
  private val onPartial: (String?) -> Unit = {},
) {
  private val main = Handler(Looper.getMainLooper())
  private var recognizer: SpeechRecognizer? = null
  private var running = false

  /** True while the phone is speaking: the microphone is closed so it cannot hear itself. */
  private var suspended = false
  private var failures = 0

  /** When the microphone last closed and why, until the recognizer reports it is ready again; for the gap log. */
  private var closedAt = 0L
  private var closedWhy = ""
  private var segmented = false
  private var segments = 0

  private fun closed(why: String) {
    if (closedAt == 0L) {
      closedAt = SystemClock.elapsedRealtime()
      closedWhy = why
    }
  }

  /** Apply new hints now: the recognizer is cancelled and started again, not rebuilt. */
  fun refresh() {
    if (!running || suspended) return
    main.removeCallbacksAndMessages(null)
    closed("hints")
    recognizer?.cancel()
    main.post { listen() }
  }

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
    closed("speaking")
    main.removeCallbacksAndMessages(null)
    onPartial(null)
    recognizer?.cancel()
  }

  /** Listen again, a moment after the phone stopped speaking. */
  fun resume() {
    if (!running || !suspended) return
    suspended = false
    main.postDelayed({ listen() }, 300)
  }

  /** Whether this phone can keep one recognizer open across phrases. */
  private fun canSegment(): Boolean = Build.VERSION.SDK_INT >= 33 && VoicePolicy.onDeviceAvailable(context)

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
      putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
      putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, context.packageName)
      putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1200L)
      putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 900L)
      if (Build.VERSION.SDK_INT >= 33) putStringArrayListExtra(RecognizerIntent.EXTRA_BIASING_STRINGS, ArrayList(hints()))
      if (segmented) putExtra(RecognizerIntent.EXTRA_SEGMENTED_SESSION, RecognizerIntent.EXTRA_SEGMENTED_SESSION)
    }

  private fun listen() {
    if (!running || suspended) return
    // The policy can change while a session is open (a refresh online): stop listening as soon as it says no.
    if (!VoicePolicy.allows(context)) {
      stop()
      onStatus(SpeechStatus.Unavailable)
      return
    }
    segmented = canSegment()
    segments = 0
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
    override fun onReadyForSpeech(params: Bundle?) {
      if (closedAt != 0L) {
        Log.d(TAG, "microphone was closed ${SystemClock.elapsedRealtime() - closedAt} ms (${closedWhy}${if (segmented) ", segmented" else ""})")
        closedAt = 0L
      }
      onStatus(SpeechStatus.Listening)
    }
    override fun onBeginningOfSpeech() = onStatus(SpeechStatus.Hearing)
    override fun onRmsChanged(rmsdB: Float) = Unit
    override fun onBufferReceived(buffer: ByteArray?) = Unit
    override fun onEndOfSpeech() {
      // In a segmented session the recognizer is still open: this is the end of a phrase, not of listening.
      if (!segmented) closed("phrase end")
      onStatus(SpeechStatus.Working)
    }
    override fun onPartialResults(partialResults: Bundle?) {
      if (suspended) return
      val text = partialResults?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()
      if (!text.isNullOrBlank()) {
        onStatus(SpeechStatus.Hearing)
        onPartial(text)
      }
    }

    /** One phrase of a segmented session: delivered like a result, while the recognizer stays open. */
    override fun onSegmentResults(segmentResults: Bundle) {
      if (suspended) return
      failures = 0
      segments++
      deliver(segmentResults)
      onStatus(SpeechStatus.Listening)
    }

    override fun onEndOfSegmentedSession() {
      if (suspended) return
      Log.d(TAG, "segmented session ended after $segments phrases")
      closed("session end")
      again(80)
    }

    private fun deliver(results: Bundle?) {
      onPartial(null)
      val texts = results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION).orEmpty()
      val conf = results?.getFloatArray(SpeechRecognizer.CONFIDENCE_SCORES)?.toList().orEmpty()
      if (texts.isNotEmpty()) onHeard(Heard(texts, conf))
    }
    override fun onEvent(eventType: Int, params: Bundle?) = Unit

    override fun onResults(results: Bundle?) {
      if (suspended) return
      failures = 0
      closed("result")
      deliver(results)
      again(80)
    }

    override fun onError(error: Int) {
      if (suspended) return
      onPartial(null)
      closed("error $error")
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

private const val TAG = "VoiceMic"
