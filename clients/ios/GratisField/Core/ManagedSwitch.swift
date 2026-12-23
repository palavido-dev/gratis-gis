// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Moving a signed-in phone to the portal that device management now requires, without stranding unsent work. The lock
/// would stop the person ever returning to the old portal, so work waiting for it must be sent first. With nothing
/// unsent the phone switches at once. Otherwise it stays on the old portal, says how much is waiting, and switches only
/// once that work has gone out. If the old portal cannot be reached the session and the work are kept, and the person
/// is told so. Nothing is ever cleared here. Mirrors Android `ManagedSwitch`.
struct ManagedSwitch {
    enum State: Equatable {
        case switched
        case held(unsent: Int, unreachable: Bool)
    }

    /// Unsent changes for the current account: queued edits, drafts, and photos still waiting.
    let unsent: () async -> Int
    /// Send what is waiting, to the current portal only. May send nothing.
    let sendNow: () async -> Void
    /// Sign out and move to the managed portal.
    let doSwitch: () async -> Void

    func apply() async -> State {
        let n = await unsent()
        if n == 0 {
            await doSwitch()
            return .switched
        }
        return .held(unsent: n, unreachable: false)
    }

    /// The person chose Send now.
    func sendAndRetry() async -> State {
        await sendNow()
        let n = await unsent()
        if n == 0 {
            await doSwitch()
            return .switched
        }
        return .held(unsent: n, unreachable: true)
    }
}
