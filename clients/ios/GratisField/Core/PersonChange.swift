// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

enum PersonChange {
    /// Whether a sign-in finished as another person than the one whose screens were open (`before` nil: nothing was open).
    static func differs(_ before: String?, _ now: String?) -> Bool {
        guard let before else { return false }
        return before != now
    }

    /// Whose screens, hidden layers and map positions are on the phone when a sign-in starts: the person the screens were built for,
    /// else the one in the stored session, else the one signed in now. Nil when none is known (a fresh phone, or an explicit sign-out).
    static func previous(screens: String?, stored: String?, signedIn: String?) -> String? {
        screens ?? stored ?? signedIn
    }
}
