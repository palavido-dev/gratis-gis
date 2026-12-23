// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What is still on the phone for the current account: changes waiting to send (edits and photos), and unfinished forms.
struct ManagedUnsent: Equatable {
    var waiting: Int
    var drafts: Int
    var total: Int { waiting + drafts }
}

/// How a Send now went. `needsSignIn` means the old portal refused the sign-in (it expired); `failed` means it could not
/// be reached or refused.
enum ManagedSendResult { case sent, needsSignIn, failed }

/// Moving a signed-in phone to the portal that device management now requires, without stranding unsent work. The lock
/// would stop the person ever returning to the old portal, so work waiting for it should be sent first. With nothing
/// unsent the phone switches at once. Otherwise it stays on the old portal and says how much is waiting, so the person can
/// send it, finish their drafts, save a copy, sign in again if the old sign-in expired, or switch anyway. Only the
/// person's explicit "switch anyway" moves a phone that still holds work. Nothing is ever cleared here: held work stays on
/// the phone under its own account. Mirrors Android `ManagedSwitch`.
struct ManagedSwitch {
    enum State: Equatable {
        case switched
        case held(ManagedUnsent, unreachable: Bool, needsSignIn: Bool)
    }

    let counts: () async -> ManagedUnsent
    /// Send what is waiting, to the current portal only.
    let sendNow: () async -> ManagedSendResult
    /// Sign out and move to the managed portal.
    let doSwitch: () async -> Void

    /// Look again: switch if nothing is waiting any more, otherwise hold.
    func apply() async -> State {
        let c = await counts()
        if c.total == 0 {
            await doSwitch()
            return .switched
        }
        return .held(c, unreachable: false, needsSignIn: false)
    }

    /// The person chose Send now.
    func sendAndRetry() async -> State {
        let result = await sendNow()
        let c = await counts()
        if c.total == 0 {
            await doSwitch()
            return .switched
        }
        return .held(c, unreachable: result == .failed, needsSignIn: result == .needsSignIn)
    }

    /// The person confirmed. The work stays on the phone, scoped to the old account.
    func switchAnyway() async -> State {
        await doSwitch()
        return .switched
    }
}
