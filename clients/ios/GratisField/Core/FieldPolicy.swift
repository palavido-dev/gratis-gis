// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What `GET /api/portal-info` says in `fieldPolicy`: the words the portal's operator set.
struct FieldPolicyWire: Codable, Equatable {
    var voice: String?
    var trackLogs: String?
}

/// How far voice capture may go. Ordered from most to least allowed, so the stricter of two is the larger.
enum VoiceMode: Int, Comparable {
    case on = 0, onDevice = 1, off = 2

    static func < (a: VoiceMode, b: VoiceMode) -> Bool { a.rawValue < b.rawValue }

    /// The mode for a word, or nil when it is not one of ours.
    static func from(word: String?) -> VoiceMode? {
        switch word?.trimmingCharacters(in: .whitespaces).lowercased() {
        case "on": return .on
        case "on_device": return .onDevice
        case "off": return .off
        default: return nil
        }
    }
}

/// What this phone may do with the microphone and with track logs: the portal's setting, made stricter (never looser)
/// by the organization's managed configuration. The same rules, words and defaults are on Android.
///
/// - A portal that does not send the setting keeps today's behaviour: everything on.
/// - A word this app does not know, from a newer portal, is read as the strictest choice, so an app never does more
///   than its portal meant.
/// - Speech on iPhone is always recognised on the phone itself (the app requires it), so "on" and "on device only"
///   behave the same here. The difference is only on Android, which can otherwise use a network recognizer.
struct FieldPolicy: Equatable {
    var voice: VoiceMode = .on
    var trackLogs = true

    static let `default` = FieldPolicy()

    /// True when speech may be used at all.
    var voiceAllowed: Bool { voice != .off }
    /// True when recognition may only run on the phone itself.
    var voiceOnDeviceOnly: Bool { voice == .onDevice }

    /// Both limits applied: the stricter voice mode, and track logs only when both allow them.
    func stricter(than other: FieldPolicy) -> FieldPolicy {
        FieldPolicy(voice: max(voice, other.voice), trackLogs: trackLogs && other.trackLogs)
    }

    /// What the portal said. Nil (an older portal) means today's behaviour.
    static func fromPortal(_ wire: FieldPolicyWire?) -> FieldPolicy {
        guard let wire else { return .default }
        let voice: VoiceMode = wire.voice == nil ? .on : (VoiceMode.from(word: wire.voice) ?? .off)
        let tracks: Bool
        switch wire.trackLogs?.trimmingCharacters(in: .whitespaces).lowercased() {
        case nil, "on": tracks = true
        default: tracks = false
        }
        return FieldPolicy(voice: voice, trackLogs: tracks)
    }

    /// The organization's managed configuration, as limits. A word that is not understood is read as the strictest
    /// choice, because the person who wrote it meant to limit something.
    static func fromManaged(voice: String?, trackLogs: String?) -> FieldPolicy {
        let v: VoiceMode
        if let voice, !voice.trimmingCharacters(in: .whitespaces).isEmpty { v = VoiceMode.from(word: voice) ?? .off } else { v = .on }
        let tracks: Bool
        switch trackLogs?.trimmingCharacters(in: .whitespaces).lowercased() {
        case nil, "", "on", "true": tracks = true
        default: tracks = false
        }
        return FieldPolicy(voice: v, trackLogs: tracks)
    }
}

/// Whether voice may be offered, set by the app whenever the policy is read. True until told otherwise.
enum VoicePolicy {
    @MainActor static var allowed = true
}
