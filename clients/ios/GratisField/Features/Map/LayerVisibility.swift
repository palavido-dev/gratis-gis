// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Which layers the person turned on or off on a collection's map, kept on the device. Only layers they touched are
/// stored, so a layer added later follows the web map's own default.
enum LayerVisibility {
    private static func key(_ collectionId: String) -> String { "map.layers.\(collectionId)" }

    static func saved(_ collectionId: String, defaults: UserDefaults = .standard) -> [String: Bool] {
        defaults.dictionary(forKey: key(collectionId)) as? [String: Bool] ?? [:]
    }

    static func save(_ collectionId: String, id: String, on: Bool, defaults: UserDefaults = .standard) {
        var all = saved(collectionId, defaults: defaults)
        all[id] = on
        defaults.set(all, forKey: key(collectionId))
    }

    /// The layers that are on: the person's choice where there is one, else the layer's own default.
    static func apply(_ layers: [MapLayerSpec], saved: [String: Bool]) -> Set<String> {
        Set(layers.filter { saved[$0.id] ?? $0.visible }.map(\.id))
    }
}
