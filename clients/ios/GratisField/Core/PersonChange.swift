// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

enum PersonChange {
    /// Whether a sign-in finished as another person than the one whose screens were open (`before` nil: nothing was open).
    static func differs(_ before: String?, _ now: String?) -> Bool {
        guard let before else { return false }
        return before != now
    }

    /// Whose open screens a sign-in started from the banner replaces: the person in the stored session, else the signed-in person
    /// the screens were built for (the same fallback as Android). Nil when nobody is signed in.
    static func previous(stored: String?, signedIn: String?) -> String? {
        stored ?? signedIn
    }
}
