// SPDX-License-Identifier: AGPL-3.0-or-later
package org.gratisgis.field.feature.auth

/** What is still on the phone for the current account: changes waiting to send (edits and photos), and unfinished forms. */
data class UnsentCounts(val waiting: Int, val drafts: Int) {
  val total: Int get() = waiting + drafts
}

/** How a Send now went. [NeedsSignIn] means the old portal refused the sign-in (it expired); [Failed] means it could not be reached or refused. */
enum class SendResult { Sent, NeedsSignIn, Failed }

/**
 * Moving a signed-in phone to the portal that device management now requires, without stranding unsent work. The lock
 * would stop the person ever returning to the old portal, so work waiting for it should be sent first. With nothing
 * unsent the phone switches at once. Otherwise it stays on the old portal and says how much is waiting, so the person
 * can send it, finish their drafts, save a copy, sign in again if the old sign-in expired, or switch anyway. Only the
 * person's explicit "switch anyway" moves a phone that still holds work. Nothing is ever cleared here: held work stays
 * on the phone under its own account.
 */
class ManagedSwitch(
  private val counts: suspend () -> UnsentCounts,
  /** Send what is waiting, to the current portal only. */
  private val sendNow: suspend () -> SendResult,
  /** Sign out and move to the managed portal. */
  private val doSwitch: () -> Unit,
) {
  sealed interface State {
    data object Switched : State
    data class Held(val counts: UnsentCounts, val unreachable: Boolean, val needsSignIn: Boolean) : State
  }

  /** Look again: switch if nothing is waiting any more, otherwise hold. */
  suspend fun apply(): State {
    val c = counts()
    if (c.total == 0) {
      doSwitch()
      return State.Switched
    }
    return State.Held(c, unreachable = false, needsSignIn = false)
  }

  /** The person chose Send now. */
  suspend fun sendAndRetry(): State {
    val result = try {
      sendNow()
    } catch (e: kotlinx.coroutines.CancellationException) {
      throw e
    } catch (_: Exception) {
      SendResult.Failed
    }
    val c = counts()
    if (c.total == 0) {
      doSwitch()
      return State.Switched
    }
    return State.Held(c, unreachable = result == SendResult.Failed, needsSignIn = result == SendResult.NeedsSignIn)
  }

  /** The person confirmed. The work stays on the phone, scoped to the old account. */
  fun switchAnyway(): State {
    doSwitch()
    return State.Switched
  }
}
