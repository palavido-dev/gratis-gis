// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// How one record looks on the map, for a row in a list: its shape, its colours and, when the layer is drawn by
/// unique values, the class it falls in. Computed from the layer's cached look and the record's own answers, so it
/// needs no network. Mirrors Android's `RecordSymbol`.
struct RecordSymbol: Equatable {
    let kind: GeometryKind
    /// A CSS colour: the dot, the line, or the polygon's fill.
    let color: String
    /// A CSS colour for a point's edge or a polygon's outline.
    let strokeColor: String
    /// 0 to 1: the polygon fill's opacity, with the layer's opacity in.
    let fillOpacity: Double
    /// The class value when the layer is classified by unique values and the record has one.
    let classValue: String?
}

enum RecordSymbols {
    /// The layer's look with no record to classify (a deleted record, or one not on the phone): the plain symbol.
    static func plain(_ spec: MapLayerSpec) -> RecordSymbol { of(spec, nil) }

    /// The symbol for a record with `properties` (its answers) on `spec`'s layer. `labels` is the form's own words for
    /// the class field's values (`value` to `label`); a value it does not name shows as the tidied value.
    static func of(_ spec: MapLayerSpec, _ properties: [String: JSONValue]?, labels: [String: String] = [:]) -> RecordSymbol {
        let paint = spec.paint
        var color = paint.swatchColor(spec.kind)
        var classValue: String? = nil
        var driven = false
        if let properties {
            switch paint.renderer {
            case .simple:
                break
            case .uniqueValues(let field, let categories):
                // The first category with the value wins, as in the map's own match expression.
                if let v = text(properties[field]), let hit = categories.first(where: { $0.value == v }) {
                    color = hit.color
                    classValue = labels[hit.value].flatMap { $0.isEmpty ? nil : $0 } ?? tidy(hit.value)
                    driven = true
                }
            case .classBreaks(let field, let stops, let colors):
                if let n = text(properties[field]).flatMap { Double($0) }, let classes = WebMapStyles.normalizeClassBreaks(stops: stops, colors: colors) {
                    // MapLibre `step`: below the first stop is the first colour, a stop's own value starts its colour.
                    let i = (classes.stops.lastIndex(where: { n >= $0 }).map { $0 + 1 }) ?? 0
                    color = classes.colors[i]
                    driven = true
                }
            case .timeBins(let field, let boundaries, let binColors, let defaultColor):
                let ok = !boundaries.isEmpty && binColors.count == boundaries.count + 1
                if case .string(let v)? = properties[field], ok {
                    let i = boundaries.firstIndex(where: { v < $0 }) ?? boundaries.count
                    color = binColors[i]
                } else {
                    color = defaultColor
                }
                driven = true
            }
        }
        let stroke: String
        switch spec.kind {
        case .point: stroke = paint.point.strokeColor
        case .line: stroke = color
        // A data-driven polygon is outlined in its class colour, as the map does.
        case .polygon: stroke = driven ? color : paint.polygon.strokeColor
        }
        return RecordSymbol(kind: spec.kind, color: color, strokeColor: stroke,
                            fillOpacity: (spec.kind == .polygon ? paint.polygon.fillOpacity : 1) * paint.opacity, classValue: classValue)
    }

    private static func text(_ v: JSONValue?) -> String? {
        switch v {
        case .string(let s)?: return s.isEmpty ? nil : s
        case .number(let d)?: return d == d.rounded() && abs(d) < 1e15 ? String(Int(d)) : String(d)
        case .bool(let b)?: return b ? "true" : "false"
        default: return nil
        }
    }

    /// A stored code that reads as one word ("downed_tree") as words; anything else as it is.
    static func tidy(_ value: String) -> String {
        let s = value.trimmingCharacters(in: .whitespaces)
        if !s.contains("_") || s.contains(" ") { return s }
        let words = s.replacingOccurrences(of: "_", with: " ").trimmingCharacters(in: .whitespaces)
        return String(words.prefix(1)).uppercased() + String(words.dropFirst())
    }
}
