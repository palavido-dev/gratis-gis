// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// How a collection opens: on its map, or on its start screen (forms and tables, no place to choose).
enum CollectionEntry: Equatable {
    case map, form
}

/// One layer a form-first collection collects into (`data.targets[]`): a data-layer item and its sublayer key.
struct CollectionTarget: Equatable {
    var dataLayerId: String
    var layerKey: String?
}

enum CollectionEntryRules {
    /// The same rule as Android's `CollectionEntryRules.resolve` and `resolveCollectionEntry` in
    /// `packages/shared-types/src/data-collection.ts`; keep the three in step.
    ///
    /// An explicit `entry` of `map` or `form` wins (`map` on a collection with no map is form-first). With `auto` or
    /// nothing, a collection with no map is form-first; one with a map is map-first when any addable layer has
    /// geometry, or when nothing is addable (the map is all there is to show), and form-first otherwise.
    static func resolve(data: JSONValue?, layers all: [LayerRecord], links: [RelatedLink] = []) -> CollectionEntry {
        // A related table is added from its parent's details, so it never makes a collection form-first.
        let layers = withoutChildren(all, links: links)
        let entry = data?["entry"]?.stringValue
        let hasMap = !(data?["mapId"]?.stringValue ?? "").isEmpty
        if entry == "map" { return hasMap ? .map : .form }
        if entry == "form" { return .form }
        if !hasMap { return .form }
        let spatial = layers.contains { $0.addable && $0.geometryType != nil }
        let anyAddable = layers.contains { $0.addable }
        return (spatial || !anyAddable) ? .map : .form
    }

    /// The layers the start screen offers a new record on: addable tables, and addable point layers. A point layer is
    /// placed by the form's own location question (as Survey123 does), so a form-first collection can collect into one
    /// with no map. A line or polygon layer needs a shape drawn on a map and is not offered here. A related table is
    /// added from its parent's details.
    static func formTargets(_ layers: [LayerRecord], links: [RelatedLink] = []) -> [LayerRecord] {
        withoutChildren(layers, links: links).filter { $0.addable && ($0.geometryType == nil || FormPlacement.isPointLayer($0.geometryType)) }
    }

    static func withoutChildren(_ layers: [LayerRecord], links: [RelatedLink]) -> [LayerRecord] {
        if links.isEmpty { return layers }
        return layers.filter { layer in
            !links.contains { $0.dataLayerId == layer.dataLayerId && $0.childLayerKey == layer.layerKey }
        }
    }
}

extension ItemSummary {
    /// The layers a form-first collection lists in `data.targets`, in order. Empty when there are none.
    var targets: [CollectionTarget] {
        (data?["targets"]?.arrayValue ?? []).compactMap { t in
            guard let id = t["dataLayerId"]?.stringValue, !id.isEmpty else { return nil }
            let key = t["layerKey"]?.stringValue
            return CollectionTarget(dataLayerId: id, layerKey: (key?.isEmpty ?? true) ? nil : key)
        }
    }

    /// True when the app can open this collection: it has a map, or it lists the layers it collects into.
    var isUsable: Bool { hasMap || !targets.isEmpty }
}
