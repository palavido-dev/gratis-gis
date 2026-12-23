// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

/**
 * Moving a signed-in phone to the portal that device management now requires, without stranding unsent work. The lock
 * would stop the person ever returning to the old portal, so work waiting for it must be sent first. With nothing
 * unsent the phone switches at once. Otherwise it stays on the old portal, says how much is waiting, and switches
 * only once that work has gone out. If the old portal cannot be reached the session and the work are kept, and the
 * person is told so. Nothing is ever cleared here.
 */
class ManagedSwitch(
  /** Unsent changes for the current account: queued edits, drafts, and photos still waiting. */
  private val unsent: suspend () -> Int,
  /** Send what is waiting, to the current portal only. May fail or send nothing. */
  private val sendNow: suspend () -> Unit,
  /** Sign out and move to the managed portal. */
  private val doSwitch: () -> Unit,
) {
  sealed interface State {
    data object Switched : State
    data class Held(val unsent: Int, val unreachable: Boolean) : State
  }

  suspend fun apply(): State {
    val n = unsent()
    if (n == 0) {
      doSwitch()
      return State.Switched
    }
    return State.Held(n, unreachable = false)
  }

  /** The person chose Send now. */
  suspend fun sendAndRetry(): State {
    try {
      sendNow()
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (_: Exception) {
      // Unreachable: the work is counted again below and kept.
    }
    val n = unsent()
    if (n == 0) {
      doSwitch()
      return State.Switched
    }
    return State.Held(n, unreachable = true)
  }
}
