// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Settings an organization's device management pushes to the app (managed app configuration, read from
/// `com.apple.configuration.managed`). The keys are the same on Android, so one set of names works for both.
///
/// - `portal_url` (string): the portal address people sign in to.
/// - `lock_portal_url` (boolean): when true, the address cannot be changed on the phone.
///
/// A value that is not a usable address is ignored, so a typo in the management console never leaves a phone with
/// nowhere to sign in.
struct ManagedConfig: Equatable {
    let portalUrl: String?
    let lockPortalUrl: Bool

    static let none = ManagedConfig(portalUrl: nil, lockPortalUrl: false)
    static let suiteKey = "com.apple.configuration.managed"

    /// True when this phone must only talk to `portalUrl`. A lock without an address means nothing.
    var locked: Bool { lockPortalUrl && portalUrl != nil }

    /// Whether `url` is the managed portal, ignoring case and a trailing slash.
    func isManagedPortal(_ url: String) -> Bool {
        guard let portalUrl else { return false }
        return Self.norm(url) == Self.norm(portalUrl)
    }

    private static func norm(_ url: String) -> String { AppModel.normalized(url).lowercased() }

    /// Read the two keys from the managed dictionary. The strings "true" and "false" count as booleans.
    static func parse(_ dict: [String: Any]?) -> ManagedConfig {
        guard let dict else { return .none }
        var url: String?
        if let raw = dict["portal_url"] as? String {
            let n = AppModel.normalized(raw)
            // A managed address reaches a whole fleet, so it must be https: plain http (even to a private address) is ignored.
            if n.lowercased().hasPrefix("https://"), SignInTrust.isAllowedAddress(n) { url = n }
        }
        var lock = false
        switch dict["lock_portal_url"] {
        case let b as Bool: lock = b
        case let s as String: lock = s.trimmingCharacters(in: .whitespaces).lowercased() == "true"
        default: break
        }
        return ManagedConfig(portalUrl: url, lockPortalUrl: lock)
    }

    /// What the device manager has pushed right now.
    static func current(_ defaults: UserDefaults = .standard) -> ManagedConfig {
        parse(defaults.dictionary(forKey: suiteKey))
    }
}
