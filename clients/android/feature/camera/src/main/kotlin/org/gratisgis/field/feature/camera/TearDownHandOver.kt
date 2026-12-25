// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.camera

/**
 * What a form that is torn down without a leave does with the files that reach its record at the end. Kept apart from the
 * view model so it can be tested without one.
 */
object TearDownHandOver {
  sealed interface Outcome {
    /** The same record was reopened since: the new form takes these files and owns the draft and the open state. */
    data class HandOver(val files: List<PhotoResultHolder.Arrival>) : Outcome

    /** Nobody reopened it: write these files into the draft (when the form writes at all), then close this opening. */
    data class Save(val arrived: Map<String, List<String>>) : Outcome
  }

  /**
   * Called once, at once, when the form is torn down. The arrivals so far are files the form already saw and has in its
   * answers; a photo the person removed is still among them, so they are thrown away. What the holder returns later is
   * only what arrived during the final wait.
   */
  fun discardEarlier(holder: PhotoResultHolder, record: String, opening: Long) {
    holder.drainArrived(record, opening)
  }

  /** After the wait for shots still being saved: what to do with what arrived during it. */
  suspend fun decide(holder: PhotoResultHolder, record: String, opening: Long, waitForShots: Boolean, shotWaitMs: Long): Outcome {
    if (waitForShots) holder.awaitShots(record, shotWaitMs)
    val arrivals = holder.drainArrived(record, opening)
    // The record's own opening number went up: it was reopened. Another record being open says nothing about this one.
    if (holder.generation(record) != opening) return Outcome.HandOver(arrivals)
    val arrived = arrivals.filter { it.questionKey != LAYER_ATTACHMENTS_KEY }.groupBy({ it.questionKey }, { it.blobId })
    return Outcome.Save(arrived)
  }
}
