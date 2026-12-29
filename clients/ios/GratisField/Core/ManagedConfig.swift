// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Settings an organization's device management pushes to the app (managed app configuration, read from
/// `com.apple.configuration.managed`). The keys are the same on Android, so one set of names works for both.
///
/// - `portal_url` (string): the portal address people sign in to.
/// - `lock_portal_url` (boolean): when true, the address cannot be changed on the phone.
///
/// - `voice` (string) and `track_logs` (boolean): limits on voice capture and track logs, see below.
/// - `clear_on_revoke` (boolean, default false) and `clear_unsent_on_revoke` (boolean, default false): see below.
///
/// - `allow_gallery_copy` (boolean, default true): when false, photos are never copied to the phone's gallery and the
///   "also save photos to the gallery" switch is not shown. A copy already in the gallery is left alone.
///
/// A value that is not a usable address is ignored, so a typo in the management console never leaves a phone with
/// nowhere to sign in.
struct ManagedConfig: Equatable {
    let portalUrl: String?
    let lockPortalUrl: Bool
    /// When the portal confirms the account was disabled or deleted, clear this phone's copies of its data. Unsent work
    /// is held, not cleared. Default false. Only counts with a `portalUrl`.
    var clearOnRevoke = false
    /// Also clear the held unsent work, after the person saves it to a file or taps Done, and at the latest after 14
    /// days. Default false. Needs `clearOnRevoke`.
    var clearUnsentOnRevoke = false
    /// `voice` (string: `on`, `on_device` or `off`) and `track_logs` (boolean): limits on this phone. They can only make the
    /// portal's own setting stricter, never looser. Blank means no limit. A word that is not understood limits the most.
    var voice: String?
    var trackLogs: String?
    /// `allow_gallery_copy`: false turns gallery copies off. True when not set.
    var allowGalleryCopy = true

    /// The voice and track log limits as a policy to combine with the portal's.
    var fieldLimits: FieldPolicy { FieldPolicy.fromManaged(voice: voice, trackLogs: trackLogs) }

    static let none = ManagedConfig(portalUrl: nil, lockPortalUrl: false)
    static let suiteKey = "com.apple.configuration.managed"

    /// True when this phone must only talk to `portalUrl`. A lock without an address means nothing.
    var locked: Bool { lockPortalUrl && portalUrl != nil }

    /// Whether this phone is managed (an address was pushed) and the organization asked for clearing.
    var clearsOnRevoke: Bool { portalUrl != nil && clearOnRevoke }
    /// Whether held unsent work is cleared too. Never without `clearsOnRevoke`.
    var clearsUnsent: Bool { clearsOnRevoke && clearUnsentOnRevoke }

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
        func flag(_ key: String) -> Bool {
            switch dict[key] {
            case let b as Bool: return b
            case let s as String: return s.trimmingCharacters(in: .whitespaces).lowercased() == "true"
            default: return false
            }
        }
        var voice: String?
        if let raw = dict["voice"] as? String { voice = raw.trimmingCharacters(in: .whitespaces) }
        var tracks: String?
        switch dict["track_logs"] {
        case let b as Bool: tracks = b ? "on" : "off"
        case let s as String: tracks = s.trimmingCharacters(in: .whitespaces)
        default: tracks = nil
        }
        // Only an explicit false turns it off, so a typo in the console never takes a feature away.
        let allowGalleryCopy: Bool
        switch dict["allow_gallery_copy"] {
        case let b as Bool: allowGalleryCopy = b
        case let s as String: allowGalleryCopy = s.trimmingCharacters(in: .whitespaces).lowercased() != "false"
        default: allowGalleryCopy = true
        }
        return ManagedConfig(portalUrl: url, lockPortalUrl: flag("lock_portal_url"),
                             clearOnRevoke: flag("clear_on_revoke"), clearUnsentOnRevoke: flag("clear_unsent_on_revoke"),
                             voice: voice, trackLogs: tracks, allowGalleryCopy: allowGalleryCopy)
    }

    /// What the device manager has pushed right now.
    static func current(_ defaults: UserDefaults = .standard) -> ManagedConfig {
        parse(defaults.dictionary(forKey: suiteKey))
    }
}
