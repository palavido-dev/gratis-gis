// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// When the background send may run, from the "how records are sent" setting. The setting is one number, the same
/// one the Android app stores: 0 right away, -1 manual, or a count of minutes between sends. A record is always
/// queued first, and Sync now in the Outbox sends in every mode.
enum SendPolicy {
    static let immediate = 0
    static let manual = -1
    /// The choices offered, in order.
    static let choices: [Int] = [immediate, 5, 15, 30, 60, manual]

    /// A stored value that is not on the list sends right away, so a bad value never stops sending silently.
    static func clean(_ value: Int) -> Int { choices.contains(value) ? value : immediate }

    enum Decision: Equatable {
        case now
        case never
        /// Not due yet: ask again after this many seconds.
        case wait(TimeInterval)
    }

    /// `holdUntil` is the end of the Undo window after a save: nothing is sent before it, in any timed mode, so a
    /// record can still be taken back before it leaves the phone.
    static func decide(minutes: Int, lastPassEnd: Date?, now: Date, holdUntil: Date? = nil) -> Decision {
        let mode = clean(minutes)
        if mode == manual { return .never }
        var due = now
        if mode != immediate, let last = lastPassEnd { due = last.addingTimeInterval(TimeInterval(mode) * 60) }
        if let hold = holdUntil, hold > due { due = hold }
        return now >= due ? .now : .wait(due.timeIntervalSince(now))
    }
}
