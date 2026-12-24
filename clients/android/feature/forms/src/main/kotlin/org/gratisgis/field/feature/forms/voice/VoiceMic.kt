// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

import android.content.Context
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
      hints = hints,
      onHeard = { heard -> handler?.invoke(heard) },
      onStatus = { s ->
        status = s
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
  }

  /** The words to bias the recognizer toward. A change while listening restarts the loop with them. */
  fun setHints(next: List<String>) {
    if (next == hints) return
    hints = next
    if (loop != null) {
      stop()
      start()
    }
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
