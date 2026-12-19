// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A portal this phone has signed in to before, kept so a person who works for several can switch in one tap.
/// Holds no secrets: sessions are not kept.
struct SavedPortal: Codable, Equatable, Identifiable {
    var url: String
    var name: String?
    /// The account last signed in here, shown on the card.
    var username: String?
    var lastUsed: Double
    var id: String { SavedPortals.key(url) }
    /// "demo.gratisgis.org" for the card.
    var host: String { url.components(separatedBy: "://").last?.trimmingTrailingSlashes() ?? url }
}

/// The list of saved portals, newest first. Pure functions so tests need no phone.
enum SavedPortals {
    static let maxCount = 12
    static let defaultsKey = "app.savedPortals"

    static func key(_ url: String) -> String { url.trimmingCharacters(in: .whitespacesAndNewlines).trimmingTrailingSlashes().lowercased() }

    static func remember(_ list: [SavedPortal], url: String, name: String?, username: String?, now: Double) -> [SavedPortal] {
        let clean = url.trimmingCharacters(in: .whitespacesAndNewlines).trimmingTrailingSlashes()
        if clean.isEmpty { return list }
        let old = list.first { key($0.url) == key(clean) }
        let entry = SavedPortal(url: clean, name: name ?? old?.name, username: username ?? old?.username, lastUsed: now)
        return Array(([entry] + list.filter { key($0.url) != key(clean) }).prefix(maxCount))
    }

    static func forget(_ list: [SavedPortal], url: String) -> [SavedPortal] { list.filter { key($0.url) != key(url) } }

    static func load(_ defaults: UserDefaults) -> [SavedPortal] {
        defaults.data(forKey: defaultsKey).flatMap { try? JSONDecoder().decode([SavedPortal].self, from: $0) } ?? []
    }

    static func save(_ list: [SavedPortal], _ defaults: UserDefaults) {
        if let data = try? JSONEncoder().encode(list) { defaults.set(data, forKey: defaultsKey) }
    }
}
