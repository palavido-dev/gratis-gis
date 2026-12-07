// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One label and value on the details sheet.
struct DetailField: Equatable, Identifiable {
    let label: String
    let value: String
    var id: String { label }
}

/// What the details sheet shows for one feature. Built from the stored record only, so it works offline and for a
/// record still in the outbox. Mirrors the read side of Android's `FeatureDetailsViewModel`.
struct FeatureDetails: Equatable {
    var globalId: String
    var title: String
    /// The layer's name.
    var subtitle: String
    /// "34.005800, -117.679100" for a point, nil for a line, polygon or table row.
    var coordinates: String?
    var fields: [DetailField]
    /// Waiting in the outbox, not on the portal yet.
    var queued: Bool
    /// ISO time the record was last changed on this phone or the portal, when known.
    var lastEditedAt: String?

    /// Property names that are plumbing, not answers.
    static let hiddenKeys: Set<String> = ["gps_accuracy_m", "gps_below_requirement", "global_id", "globalid", "objectid", "id"]

    /// The feature's own name: a field called name, title or label, else the first text value, else the layer name.
    static func title(properties: [String: JSONValue], order: [String], layerLabel: String) -> String {
        for wanted in ["name", "title", "label"] {
            if let key = order.first(where: { $0.lowercased() == wanted }), let text = text(properties[key]), !text.isEmpty { return text }
        }
        for key in order {
            if case .string(let s)? = properties[key], !s.trimmingCharacters(in: .whitespaces).isEmpty, !isDateLike(s) { return s }
        }
        return layerLabel
    }

    private static func isDateLike(_ s: String) -> Bool { s.count >= 10 && s.prefix(4).allSatisfy(\.isNumber) && s.dropFirst(4).first == "-" }

    static func text(_ v: JSONValue?) -> String? {
        switch v {
        case .string(let s)?: return s
        case .number(let n)?: return n == n.rounded() && abs(n) < 1e15 ? String(Int64(n)) : String(n)
        case .bool(let b)?: return b ? "Yes" : "No"
        default: return nil
        }
    }

    /// `fieldsJson` is the layer's `FeatureField[]`: its order gives the field order and `label` the display name.
    static func build(globalId: String, layerLabel: String, fieldsJson: String, properties: JSONValue?, geometry: JSONValue?,
                      queued: Bool, lastEditedAt: String?) -> FeatureDetails {
        let props = properties?.objectValue ?? [:]
        var order: [String] = []
        var labels: [String: String] = [:]
        for f in JSONValue.parse(fieldsJson)?.arrayValue ?? [] {
            guard let name = f["name"]?.stringValue else { continue }
            order.append(name)
            let label = f["label"]?.stringValue ?? ""
            labels[name] = label.trimmingCharacters(in: .whitespaces).isEmpty ? name : label
        }
        for key in props.keys.sorted() where !order.contains(key) { order.append(key) }
        let shown = order.filter { !hiddenKeys.contains($0.lowercased()) && !$0.hasPrefix("_") }
        let fields = shown.compactMap { key -> DetailField? in
            guard let value = text(props[key]), !value.isEmpty else { return nil }
            return DetailField(label: labels[key] ?? key, value: value)
        }
        return FeatureDetails(globalId: globalId, title: title(properties: props, order: shown, layerLabel: layerLabel),
                              subtitle: layerLabel, coordinates: pointText(geometry), fields: fields, queued: queued,
                              lastEditedAt: lastEditedAt)
    }

    static func pointText(_ geometry: JSONValue?) -> String? {
        guard geometry?["type"]?.stringValue == "Point", let c = geometry?["coordinates"]?.arrayValue, c.count >= 2,
              let lon = c[0].doubleValue, let lat = c[1].doubleValue else { return nil }
        return String(format: "%.6f, %.6f", lat, lon)
    }
}
