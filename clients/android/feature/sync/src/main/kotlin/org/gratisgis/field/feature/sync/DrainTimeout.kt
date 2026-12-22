// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.sync

import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/** A send pass stopped moving for longer than it is allowed to. Not a cancellation, so callers can tell it apart. */
class DrainTimedOut : Exception("The send pass made no progress and was stopped")

/** The work calls [touch] each time it gets somewhere (a row done, a step finished). */
class DrainProgress(private val clock: () -> Long) {
  @Volatile private var last = clock()
  fun touch() { last = clock() }
  fun idleMs(): Long = clock() - last
}

/**
 * Run [block] with a limit on how long it may go without progress. Past the limit the work is
 * cancelled and [DrainTimedOut] is thrown. A slow pass that keeps finishing rows is never cut off;
 * only one that stops moving is. Mirrors the iOS app's outbox timeout. Time is a monotonic clock, so a clock
 * correction cannot fire it early or late.
 *
 * Cancellation only interrupts work that suspends. A blocking call (the JavaScript engine, a Room query) runs to
 * its end first, and the timeout takes effect after it.
 */
suspend fun <T> withIdleTimeout(
  idleMs: Long,
  checkEveryMs: Long = 5_000,
  clock: () -> Long = { System.nanoTime() / 1_000_000 },
  block: suspend (DrainProgress) -> T,
): T {
  val progress = DrainProgress(clock)
  return coroutineScope {
    val work = async { block(progress) }
    val watchdog = launch {
      while (true) {
        delay(checkEveryMs)
        if (progress.idleMs() > idleMs) throw DrainTimedOut()
      }
    }
    try {
      work.await()
    } finally {
      watchdog.cancel()
    }
  }
}
