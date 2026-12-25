// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// An organization can require its identity provider (Entra, Okta and the like). The portal then refuses a token that came
/// from a password sign-in, with this 401 text (`PROVIDER_ONLY_MESSAGE` in the portal API). The phone shows its own plain
/// words for it instead of "your sign-in has expired", which would send the person round in a circle.
enum ProviderOnly {
    /// The start of the portal's refusal. The rest of the sentence may be reworded by the portal, so only this is matched.
    static let refusalPrefix = "This organization requires signing in through its identity provider"

    static func isRefusal(status: Int, message: String?) -> Bool {
        status == 401 && (message?.hasPrefix(refusalPrefix) ?? false)
    }
}
