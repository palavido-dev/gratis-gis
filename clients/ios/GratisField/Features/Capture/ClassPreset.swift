// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The answer a tapped class of the Collect list starts a new record with: the styling field and the class's value
/// (the PWA calls it `presetAttributes`; Android has the same `ClassPreset`). It is a start, never a lock: a visible,
/// editable question holds it as an ordinary answer the person can change; a question that is hidden, read only or not
/// on the form still gets it when the record is saved, because the class is how the layer is drawn.
struct ClassPreset: Equatable {
    var field: String
    var value: String

    /// Reserved draft key. A draft keeps its preset inside its saved answers (as `SchemaDrift` keeps its hash), so a
    /// record resumed after the app was killed still gets the value on a field the form does not show.
    static let key = "__classPreset"

    /// The value as the field wants it: a number for a numeric field, a boolean for a yes/no one, else the text.
    func typed(fieldType: String?) -> JSONValue {
        let t = value.trimmingCharacters(in: .whitespaces)
        switch fieldType?.lowercased() {
        case "integer", "number", "double", "float", "decimal", "bigint", "smallint", "real":
            if let i = Int64(t) { return .number(Double(i)) }
            if let d = Double(t) { return .number(d) }
            return .string(value)
        case "boolean", "bool":
            switch t.lowercased() {
            case "true", "yes", "1": return .bool(true)
            case "false", "no", "0": return .bool(false)
            default: return .string(value)
            }
        default:
            return .string(value)
        }
    }

    var json: JSONValue { .object(["field": .string(field), "value": .string(value)]) }

    static func from(_ v: JSONValue?) -> ClassPreset? {
        guard let f = v?["field"]?.stringValue, !f.isEmpty, let value = v?["value"]?.stringValue else { return nil }
        return ClassPreset(field: f, value: value)
    }
}
