// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The version lines on the Account screen: this app's own, and the portal's.
enum AppVersion {
    /// "0.0.5 (501)": the bundle's version and build, set by the release workflow from the ios-v tag and run number.
    static var current: String {
        label(short: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String,
              build: Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String)
    }

    static func label(short: String?, build: String?) -> String {
        let s = (short ?? "").isEmpty ? "?" : short!
        guard let b = build, !b.isEmpty else { return s }
        return "\(s) (\(b))"
    }

    /// The portal's version as it reports it, with a leading "v" only when it is a bare number such as "2.1.2".
    static func portalLabel(_ version: String) -> String {
        guard let first = version.first, first.isNumber else { return version }
        return "v" + version
    }
}
