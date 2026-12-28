// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The form a collection binds to one layer. The same rule as `boundFormFor` in `packages/shared-types/src/data-collection.ts`
/// and as Android's `LayerFormBinding`; keep the three in step.
///
/// A layer's own entry in `layerForms` (keyed `<data layer item id>|<layer key>`) wins. Its `formItemId` is a form id, or
/// null for "no custom form", and null does not fall back. A layer with no entry uses `formBindings[<layer key>]`, the older
/// binding that every layer with that key shares. An empty or non-text id counts as none.
enum LayerFormBinding {
    static func boundFormItemId(data: JSONValue?, dataLayerId: String, layerKey: String) -> String? {
        if let own = data?["layerForms"]?["\(dataLayerId)|\(layerKey)"], own.objectValue != nil {
            return id(own["formItemId"])
        }
        if let byKey = data?["formBindings"]?[layerKey], byKey.objectValue != nil {
            return id(byKey["formItemId"])
        }
        return nil
    }

    private static func id(_ value: JSONValue?) -> String? {
        guard let text = value?.stringValue, !text.isEmpty else { return nil }
        return text
    }
}
