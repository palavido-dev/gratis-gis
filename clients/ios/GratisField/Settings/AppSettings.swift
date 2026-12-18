// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import Foundation
import SwiftUI

/// The Account screen's Preferences, kept on the device. Same options as the
/// Android app (`app.settings`): theme, left-handed controls, keep the screen
/// on, and a stricter GPS accuracy than the collection asks for.
///
/// The GPS value is only ever a stricter bound. The rule that combines it with
/// the collection's requirement lives in the engine (`gps.accuracy`), never
/// here (plan/gps-accuracy-contract.md).
final class AppSettings: ObservableObject {
    enum Theme: String, CaseIterable, Identifiable {
        case system, light, dark
        var id: String { rawValue }
        var titleKey: LocalizedStringKey {
            switch self {
            case .system: return "account_theme_system"
            case .light: return "account_theme_light"
            case .dark: return "account_theme_dark"
            }
        }
        var colorScheme: ColorScheme? {
            switch self {
            case .system: return nil
            case .light: return .light
            case .dark: return .dark
            }
        }
    }

    /// Accepted range for the stricter GPS accuracy, in metres. Matches Android's Account screen.
    static let gpsRequiredRange: ClosedRange<Double> = 0.1...1000

    private let defaults: UserDefaults

    @Published var theme: Theme { didSet { defaults.set(theme.rawValue, forKey: Key.theme) } }
    @Published var leftHanded: Bool { didSet { defaults.set(leftHanded, forKey: Key.leftHanded) } }
    @Published var keepScreenOn: Bool { didSet { defaults.set(keepScreenOn, forKey: Key.keepScreenOn) } }
    /// Also copy photos taken in the app to the Photos library. Off by default.
    @Published var saveToGallery: Bool { didSet { defaults.set(saveToGallery, forKey: Key.saveToGallery) } }
    /// How records are sent: see SendPolicy. Right away unless changed.
    @Published var sendMinutes: Int { didSet { defaults.set(sendMinutes, forKey: Key.sendMinutes) } }
    /// nil means "no stricter requirement on this device".
    @Published private(set) var gpsRequiredM: Double?

    private enum Key {
        static let theme = "app.settings.theme"
        static let leftHanded = "app.settings.leftHanded"
        static let keepScreenOn = "app.settings.keepScreenOn"
        static let saveToGallery = "app.settings.saveToGallery"
        static let gpsRequiredM = "app.settings.gpsRequiredM"
        static let sendMinutes = "app.settings.sendMinutes"
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        theme = Theme(rawValue: defaults.string(forKey: Key.theme) ?? "") ?? .system
        leftHanded = defaults.bool(forKey: Key.leftHanded)
        keepScreenOn = defaults.bool(forKey: Key.keepScreenOn)
        saveToGallery = defaults.bool(forKey: Key.saveToGallery)
        sendMinutes = SendPolicy.clean(defaults.integer(forKey: Key.sendMinutes))
        let stored = defaults.object(forKey: Key.gpsRequiredM) as? Double
        gpsRequiredM = stored.flatMap { Self.gpsRequiredRange.contains($0) ? $0 : nil }
    }

    enum GpsEntry: Equatable {
        case cleared
        case set(Double)
        case invalid
    }

    /// Parse what was typed in the field. Empty clears it; a comma is accepted as the decimal mark.
    static func parseGps(_ text: String) -> GpsEntry {
        let t = text.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: ",", with: ".")
        if t.isEmpty { return .cleared }
        guard let v = Double(t), gpsRequiredRange.contains(v) else { return .invalid }
        return .set(v)
    }

    /// Applies a typed value. Returns false when it was invalid and nothing changed.
    @discardableResult
    func applyGps(_ text: String) -> Bool {
        switch Self.parseGps(text) {
        case .cleared:
            gpsRequiredM = nil
            defaults.removeObject(forKey: Key.gpsRequiredM)
            return true
        case .set(let v):
            gpsRequiredM = v
            defaults.set(v, forKey: Key.gpsRequiredM)
            return true
        case .invalid:
            return false
        }
    }
}
