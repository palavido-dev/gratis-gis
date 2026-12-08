// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Which layers the person turned on or off on a collection's map, kept on the device. Only a layer whose state
/// differs from the web map's own is stored (Android's `visibilityOverrides`), so a layer switched back to its default
/// follows the web map again and a layer added later starts with its own default. One dictionary under one key,
/// `[collectionId: [layerId: Bool]]`, so signing out clears it with one call.
enum LayerVisibility {
    static let key = "map.layers"

    private static func all(_ defaults: UserDefaults) -> [String: [String: Bool]] {
        defaults.dictionary(forKey: key) as? [String: [String: Bool]] ?? [:]
    }

    static func saved(_ collectionId: String, defaults: UserDefaults = .standard) -> [String: Bool] {
        all(defaults)[collectionId] ?? [:]
    }

    /// Record a choice. `isDefault` is the layer's own state in the web map: a choice equal to it removes the entry.
    static func save(_ collectionId: String, id: String, on: Bool, isDefault: Bool, defaults: UserDefaults = .standard) {
        var everything = all(defaults)
        var mine = everything[collectionId] ?? [:]
        if on == isDefault { mine.removeValue(forKey: id) } else { mine[id] = on }
        everything[collectionId] = mine.isEmpty ? nil : mine
        defaults.set(everything, forKey: key)
    }

    /// Forget every choice (the person signed out).
    static func clearAll(defaults: UserDefaults = .standard) { defaults.removeObject(forKey: key) }

    /// The layers that are on: the person's choice where there is one, else the layer's own default.
    static func apply(_ layers: [MapLayerSpec], saved: [String: Bool]) -> Set<String> {
        Set(layers.filter { saved[$0.id] ?? $0.visible }.map(\.id))
    }
}
