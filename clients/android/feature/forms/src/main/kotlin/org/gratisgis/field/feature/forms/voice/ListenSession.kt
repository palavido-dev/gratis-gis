// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.forms.voice

/**
 * What [SpeechLoop] has to decide about one recognizer start, kept apart from Android so it is unit tested. One
 * start is one session: with a segmented session it holds many phrases, otherwise one.
 *
 * - A phrase is only ever handled once: when phrases came in as segments, the whole-session result a recognizer may
 *   send at the end is ignored ([deliverFinal]).
 * - A phone that refuses the segmented request is noticed ([refusedSegmenting]): after two early failures in a row the
 *   loop falls back to one start per phrase. A busy recognizer or a taken microphone is not a refusal.
 * - New hints wait for the phrase being spoken to end ([requestRefresh]), so the first value after "point" is not cut.
 *   If no result follows the phrase, the restart is due [REFRESH_AFTER_PHRASE_MS] after it ended ([takePendingRefresh]).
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
  private var earlyFailures = 0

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

  /** The phrase ended. True when new hints are waiting for that, so the loop sets a timer in case no result follows. */
  fun speechEnded(): Boolean {
    inSpeech = false
    return refreshPending
  }

  /** The timer after a phrase has run out: true (once) when the restart is still due because no result came and nobody is speaking. */
  fun takePendingRefresh(): Boolean {
    // Someone has started a new phrase since: it is not cut. The restart waits for that phrase to end in its turn.
    if (inSpeech) return false
    val due = refreshPending
    refreshPending = false
    return due
  }

  /** A phrase arrived as a segment. True when a hints change was waiting for it, so the loop restarts now. */
  fun segment(): Boolean {
    segments++
    earlyFailures = 0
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
   * An error came. It counts as the phone refusing a segmented start when it came soon after the start, before any
   * phrase, and is a service or network kind of error: not the ordinary "heard nothing", not a busy recognizer, not a
   * taken microphone or a missing permission (those pass). True on the second such failure in a row, and later starts
   * then leave segmenting out. A phrase arriving as a segment clears the count.
   */
  fun refusedSegmenting(error: Int, now: Long): Boolean {
    if (!asked || segments > 0 || error in NOT_A_REFUSAL) return false
    if (now - startedAt > REFUSAL_WINDOW_MS) return false
    earlyFailures++
    if (earlyFailures < 2) return false
    segmentingRefused = true
    return true
  }

  companion object {
    /** SpeechRecognizer.ERROR_NO_MATCH and ERROR_SPEECH_TIMEOUT: quiet, not a refusal. */
    const val NO_MATCH = 7
    const val SPEECH_TIMEOUT = 6
    const val REFUSAL_WINDOW_MS = 2_000L

    /** How long after a phrase ends a waiting hints change restarts the recognizer if no result has come. */
    const val REFRESH_AFTER_PHRASE_MS = 1_500L

    /**
     * Errors that say nothing about segmenting: timeout (6), no match (7), audio taken (3), client (5), busy (8),
     * permission (9) and the missing language pack (12, 13), which has its own message.
     */
    val NOT_A_REFUSAL = setOf(3, 5, 6, 7, 8, 9, 12, 13)
  }
}
