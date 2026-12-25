// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The form's own words for a class value ("Downed tree" for the stored `downed_tree`), so a classified layer's rows
/// read like the form does. Read from the forms saved on the phone. A layer with no bound form, or a field that is not
/// a choice question, has none, and the row falls back to the value tidied. Mirrors Android's `ChoiceLabels`.
enum ChoiceLabels {
    /// The `value` to `label` choices of the question `field` in a (pick-list-resolved) form `schema`; empty when it has none.
    static func labelsOf(_ schema: JSONObject, field: String) -> [String: String] {
        func find(_ el: JSONValue?) -> [String: String]? {
            guard case .array(let items)? = el else { return nil }
            for item in items {
                guard case .object(let q) = item else { continue }
                // A question writes to its `bindTo.column` when it has one, else to its id.
                let column = q["bindTo"]?["column"]?.stringValue ?? q["id"]?.stringValue
                if column == field {
                    var out: [String: String] = [:]
                    if case .array(let choices)? = q["choices"] {
                        for c in choices {
                            guard case .object(let o) = c, let v = o["value"]?.stringValue else { continue }
                            out[v] = o["label"]?.stringValue ?? v
                        }
                    }
                    return out
                }
                // A repeat group's children write to another layer's table, not to this one.
                var repeats = false
                switch q["repeat"] {
                case nil, .null?, .bool(false)?, .string("false")?: break
                default: repeats = true
                }
                if !repeats, let inner = find(q["children"]) { return inner }
            }
            return nil
        }
        return find(schema["questions"]) ?? [:]
    }

    /// For each layer drawn by unique values and bound to a saved form: its class field's labels, keyed `dataLayerId/layerKey`.
    static func forLayers(_ specs: [String: MapLayerSpec], layers: [LayerRecord], db: FieldDatabase, scope: AccountScope?) async -> [String: [String: String]] {
        var out: [String: [String: String]] = [:]
        for (id, spec) in specs {
            guard case .uniqueValues(let field, _) = spec.paint.renderer,
                  let layer = layers.first(where: { $0.dataLayerId == spec.dataLayerId && $0.layerKey == spec.layerKey }),
                  let formId = layer.boundFormItemId,
                  let row = try? await db.form(id: formId), case .object(let schema)? = JSONValue.parse(row.schemaJson),
                  let resolved = try? await FormCaptureModel.resolvePickLists(schema, db: db, scope: scope) else { continue }
            let labels = labelsOf(resolved, field: field)
            if !labels.isEmpty { out[id] = labels }
        }
        return out
    }
}
