// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One tap button of a collection's board (`tapButtons.buttons[]`, packages/shared-types/src/tap-buttons.ts).
/// Mirrors Android's `TapButton`.
struct TapButton: Identifiable, Equatable {
    let id: String
    let label: String
    /// `#rrggbb`, or nil for the app's accent.
    let color: String?
    let large: Bool
    let dataLayerId: String
    let layerKey: String
    /// Field name to preset value, as the engine's `tap.build` reads it.
    let values: JSONValue
    /// The button wants the map to confirm the spot (#1813); until that is built the tap saves at once.
    let confirmOnMap: Bool
}

/// The collection's tap board, read from its `data` JSON. Reading only: the portal checks the board when the owner
/// saves it. A button this cannot read is left out rather than breaking the board.
enum TapBoard {
    static func buttons(dataJson: String?) -> [TapButton] {
        guard let dataJson, let data = JSONValue.parse(dataJson) else { return [] }
        return buttons(data: data)
    }

    static func buttons(data: JSONValue?) -> [TapButton] {
        guard case .array(let list)? = data?["tapButtons"]?["buttons"] else { return [] }
        return list.compactMap { el in
            guard case .object(let o) = el,
                  let id = o["id"]?.stringValue, !id.isEmpty,
                  let label = o["label"]?.stringValue?.trimmingCharacters(in: .whitespaces), !label.isEmpty,
                  let layer = o["dataLayerId"]?.stringValue, !layer.isEmpty else { return nil }
            let color = o["color"]?.stringValue.flatMap { isColor($0) ? $0 : nil }
            var confirm = false
            if case .bool(let b)? = o["confirmOnMap"] { confirm = b }
            var values: JSONValue = .object([:])
            if case .object? = o["values"] { values = o["values"] ?? values }
            return TapButton(id: id, label: label, color: color, large: o["size"]?.stringValue == "large",
                             dataLayerId: layer, layerKey: o["layerKey"]?.stringValue ?? "", values: values, confirmOnMap: confirm)
        }
    }

    /// True when the owner chose to open the collection on Tap mode and the board has a button to show.
    static func opensOnTap(dataJson: String?) -> Bool {
        guard let dataJson, let data = JSONValue.parse(dataJson) else { return false }
        guard case .bool(true)? = data["tapButtons"]?["defaultView"] else { return false }
        return !buttons(data: data).isEmpty
    }

    private static func isColor(_ text: String) -> Bool {
        text.range(of: "^#[0-9a-fA-F]{6}$", options: .regularExpression) != nil
    }
}
