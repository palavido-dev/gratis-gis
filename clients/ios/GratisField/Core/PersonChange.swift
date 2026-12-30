// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

enum PersonChange {
    /// Whether a sign-in finished as another person than the one whose screens were open (`before` nil: nothing was open).
    static func differs(_ before: String?, _ now: String?) -> Bool {
        guard let before else { return false }
        return before != now
    }
}
