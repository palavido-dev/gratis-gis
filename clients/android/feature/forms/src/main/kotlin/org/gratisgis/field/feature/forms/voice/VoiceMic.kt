// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import android.content.Context
import android.os.Handler
import android.os.Looper
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

/**
 * The microphone of one voice session: the recognizer loop, the phone's spoken and tone feedback, and what the
 * strip on screen shows. A form that is opened on its own makes its own; the map's hands-free session makes one
 * and hands it to each form it opens, so listening carries on from one point to the next. Whoever is in front
 * sets [handler]: the open form, else the map, which only listens for "point".
 */
@Stable
class VoiceMic(private val context: Context) {
  var active by mutableStateOf(false)
    internal set
  var status by mutableStateOf<SpeechStatus?>(null)
    internal set

  /** The last few things heard and what was done with them, newest first. */
  val lines = mutableStateListOf<String>()

  /**
   * What is being said right now, as the recognizer hears it. For the screen only: it is never acted on, never stored
   * and never logged, and it is cleared the moment the phrase is final.
   */
  var partial by mutableStateOf<String?>(null)
    private set

  /**
   * A phrase that was not a command, shown for a moment so the person sees what the phone heard and then cleared.
   * Like [partial] it is never stored or logged: people talk near their phones.
   */
  var notCommand by mutableStateOf<String?>(null)
    private set
  private val main = Handler(Looper.getMainLooper())
  private val clearNotCommand = Runnable { notCommand = null }

  /** The answer path of the question the last spoken value went into: the form scrolls to it and highlights it for a moment. */
  var spotlight by mutableStateOf<String?>(null)
    private set
  private val clearSpotlight = Runnable { spotlight = null }

  fun markFilled(path: String) {
    main.removeCallbacks(clearSpotlight)
    spotlight = path
    main.postDelayed(clearSpotlight, SPOTLIGHT_MS)
  }

  /** Points this session has saved, and the number of the one just saved for a few seconds (else null). */
  private var savedPoints = 0
  var savedNotice by mutableStateOf<Int?>(null)
    private set
  private val clearSaved = Runnable { savedNotice = null }

  /** A new hands-free session: its points are counted from 1 again. */
  fun resetSavedPoints() {
    savedPoints = 0
    savedNotice = null
  }

  /** A point of this session was saved, by voice or by the Submit button. */
  fun markSaved() {
    savedPoints++
    savedNotice = savedPoints
    main.removeCallbacks(clearSaved)
    main.postDelayed(clearSaved, SAVED_MS)
  }

  /** Sets what the strips show without a recognizer, so a picture of each state can be taken. Not used by the app. */
  @androidx.annotation.VisibleForTesting
  fun showForPreview(status: SpeechStatus?, partial: String?, notCommand: String?, saved: Int?, line: String?) {
    this.status = status
    this.active = status != null
    this.partial = partial
    this.notCommand = notCommand
    this.savedNotice = saved
    lines.clear()
    if (line != null) lines.add(line)
  }

  fun showNotCommand(text: String?) {
    main.removeCallbacks(clearNotCommand)
    notCommand = text?.takeIf { it.isNotBlank() }
    if (notCommand != null) main.postDelayed(clearNotCommand, NOT_COMMAND_MS)
  }

  /** Who gets what is heard. Null: nobody is in front, so it is dropped. */
  @Volatile var handler: ((Heard) -> Unit)? = null

  /** "Pause" was said: shared by the map and the forms, so a paused session stays paused from one record to the next. */
  @Volatile var paused = false

  /** False while the app is not on screen (the phone locked, or another app in front). Set by the session. */
  @Volatile var appVisible = true

  /** Words said after "point", waiting for the new record's form to open and take them (see [CarriedWords]). */
  val carried = CarriedWords()
  var carry: String?
    get() = carried.text
    set(value) { carried.text = value }

  private var loop: SpeechLoop? = null
  private var hints: List<String> = emptyList()
  private var released = false

  /** The tones and spoken sentences. The microphone is closed while the phone speaks, so it never hears itself. */
  private var spoken: VoiceFeedback? = null
  val feedback: VoiceFeedback
    get() = spoken ?: VoiceFeedback(context) { speaking -> if (speaking) loop?.suspend() else loop?.resume() }.also { spoken = it }

  /** Start listening; false when the phone has no recognizer. */
  fun start(): Boolean {
    if (released || loop != null) return active
    val l = SpeechLoop(
      context = context,
      hints = { hints },
      onPartial = { partial = it },
      onHeard = { heard -> handler?.invoke(heard) },
      onStatus = { s ->
        status = s
        if (s != SpeechStatus.Hearing) partial = null
        if (s == SpeechStatus.Unavailable || s == SpeechStatus.NoPermission || s == SpeechStatus.NoLanguagePack || s == SpeechStatus.NeedsSignal) {
          loop?.stop()
          loop = null
          active = false
        }
      },
    )
    if (l.start()) {
      loop = l
      active = true
    }
    return active
  }

  fun stop() {
    loop?.stop()
    loop = null
    active = false
    status = null
    partial = null
    showNotCommand(null)
    main.removeCallbacks(clearSpotlight)
    spotlight = null
    // The count of points saved belongs to the session, not to the microphone: it goes on when listening stops
    // (the screen goes off, the strip's Stop) and starts again at 1 only with a new session.
    main.removeCallbacks(clearSaved)
    savedNotice = null
  }

  /** The words to bias the recognizer toward. A change while listening restarts the loop with them. */
  fun setHints(next: List<String>) {
    if (next == hints) return
    hints = next
    // The recognizer is not rebuilt: the next listen reads the new words, and an open one is started again now.
    loop?.refresh()
  }

  fun addLine(text: String) {
    lines.add(0, text)
    while (lines.size > 3) lines.removeAt(lines.size - 1)
  }

  fun release() {
    released = true
    stop()
    spoken?.release()
    spoken = null
  }
}

/**
 * The words said after "point" ("point, cover forty"). They belong to the form that point opens and to no other: they only
 * become ready when the capture hands the point to its form, so a point that is cancelled leaves words no form will take,
 * and a form that is closed without taking ready words drops them. Setting new words always starts not ready.
 */
class CarriedWords {
  @Volatile var text: String? = null
    set(value) {
      field = value
      ready = false
    }

  @Volatile var ready = false
    private set

  /**
   * A point was handed to its form: the words are now that form's, but only when the voice session placed the point
   * ([byVoice]). A point placed by hand takes no words, so words left by a cancelled spoken point stay unread.
   */
  fun handedToForm(byVoice: Boolean) {
    if (byVoice && text != null) ready = true
  }

  /** What a form that has just come up may take: the words only when they are ready, once. */
  fun takeForForm(): String? {
    if (!ready) return null
    val words = text
    text = null
    return words
  }

  /** A form has closed: words still marked ready were never taken, so they go. Words waiting for the next point stay. */
  fun formClosed() {
    if (ready) text = null
  }
}

/** How long a phrase that was not a command stays on screen. */
private const val NOT_COMMAND_MS = 3_000L

/** How long the question just filled by voice stays highlighted. */
private const val SPOTLIGHT_MS = 2_500L

/** How long "Saved. Point N" stays on the map. */
private const val SAVED_MS = 4_000L
