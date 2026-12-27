// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

/**
 * What [SpeechLoop] has to decide about one recognizer start, kept apart from Android so it is unit tested. One
 * start is one session: with a segmented session it holds many phrases, otherwise one.
 *
 * - A phrase is only ever handled once: when phrases came in as segments, the whole-session result a recognizer may
 *   send at the end is ignored ([deliverFinal]).
 * - A phone that refuses the segmented request is noticed ([refusedSegmenting]) and the loop falls back to one start
 *   per phrase for the rest of the session.
 * - New hints wait for the phrase being spoken to end ([requestRefresh]), so the first value after "point" is not cut.
 */
class ListenSession {
  /** Segmented sessions are turned off for good once a phone has refused one. */
  var segmentingRefused = false
    private set

  /** This start asked for a segmented session. */
  var asked = false
    private set

  /** Phrases that arrived as segments in this session. */
  var segments = 0
    private set

  /** Whether the person is speaking right now (between the start and the end of a phrase). */
  var inSpeech = false
    private set

  private var startedAt = 0L
  private var refreshPending = false

  /** True once a phrase really came through as a segment: what the gap log means by "segmented". */
  val segmented: Boolean get() = segments > 0

  fun begin(canSegment: Boolean, now: Long) {
    asked = canSegment && !segmentingRefused
    segments = 0
    inSpeech = false
    refreshPending = false
    startedAt = now
  }

  fun speechBegan() { inSpeech = true }

  fun speechEnded() { inSpeech = false }

  /** A phrase arrived as a segment. True when a hints change was waiting for it, so the loop restarts now. */
  fun segment(): Boolean {
    segments++
    inSpeech = false
    val apply = refreshPending
    refreshPending = false
    return apply
  }

  /** The recognizer sent a whole-session result: deliver it only when no phrase of this session came as a segment. */
  fun deliverFinal(): Boolean = segments == 0

  /** New hints: true to restart at once (nobody is speaking), false when it waits for the phrase to end. */
  fun requestRefresh(): Boolean {
    if (inSpeech) {
      refreshPending = true
      return false
    }
    return true
  }

  /** The session ended by its own result (or error): nothing is pending, the next start reads the hints anyway. */
  fun ended() {
    refreshPending = false
    inSpeech = false
  }

  /**
   * An error came. When it came soon after a segmented start, before any phrase, and is not the ordinary "heard
   * nothing", the phone refused the request: true, and later starts leave segmenting out.
   */
  fun refusedSegmenting(error: Int, now: Long): Boolean {
    if (!asked || segments > 0 || error == NO_MATCH || error == SPEECH_TIMEOUT) return false
    if (now - startedAt > REFUSAL_WINDOW_MS) return false
    segmentingRefused = true
    return true
  }

  companion object {
    /** SpeechRecognizer.ERROR_NO_MATCH and ERROR_SPEECH_TIMEOUT: quiet, not a refusal. */
    const val NO_MATCH = 7
    const val SPEECH_TIMEOUT = 6
    const val REFUSAL_WINDOW_MS = 2_000L
  }
}
