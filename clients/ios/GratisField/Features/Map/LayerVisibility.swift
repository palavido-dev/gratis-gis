// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Which layers the person turned on or off on a collection's map, kept on the device. Only a layer whose state
/// differs from the web map's own is stored (Android's `visibilityOverrides`), so a layer switched back to its default
/// follows the web map again and a layer added later starts with its own default. One dictionary under one key,
/// `[collectionId: [layerId: Bool]]` (JSON), so signing out clears it with one call.
enum LayerVisibility {
    static let key = "map.layers"

    /// Kept as JSON text: a nested dictionary of Bools does not survive a property-list round trip reliably.
    private static func all(_ defaults: UserDefaults) -> [String: [String: Bool]] {
        guard let data = defaults.data(forKey: key) else { return [:] }
        return (try? JSONDecoder().decode([String: [String: Bool]].self, from: data)) ?? [:]
    }

    static func saved(_ collectionId: String, defaults: UserDefaults = .standard) -> [String: Bool] {
        all(defaults)[collectionId] ?? [:]
    }

    /// Record a choice. `defaultOn` is the layer's own state in the web map: a choice equal to it removes the entry.
    static func save(_ collectionId: String, id: String, on: Bool, defaultOn: Bool, defaults: UserDefaults = .standard) {
        var everything = all(defaults)
        var mine = everything[collectionId] ?? [:]
        if on == defaultOn { mine.removeValue(forKey: id) } else { mine[id] = on }
        everything[collectionId] = mine.isEmpty ? nil : mine
        defaults.set(try? JSONEncoder().encode(everything), forKey: key)
    }

    /// Forget every choice (the person signed out).
    static func clearAll(defaults: UserDefaults = .standard) { defaults.removeObject(forKey: key) }

    /// The layers that are on: the person's choice where there is one, else the layer's own default.
    static func apply(_ layers: [MapLayerSpec], saved: [String: Bool]) -> Set<String> {
        Set(layers.filter { saved[$0.id] ?? $0.visible }.map(\.id))
    }
}
