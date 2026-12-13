// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One row of a layer's legend: a CSS colour (nil for the "other" row) and the words for it.
struct LegendClass: Equatable {
    var color: String?
    var label: String
}

/// The classes a layer is drawn by, for the Layers list. `classes` is empty for a single symbol. Same rows and
/// words as the portal map legend (`map/legend.tsx`) and the PWA field app; Android builds the same.
struct LayerLegend: Equatable {
    var field: String?
    var classes: [LegendClass]

    /// More classes than this fold behind "Show all".
    static let collapsedRows = 5
    static let single = LayerLegend(field: nil, classes: [])

    /// `otherLabel` words the catch-all row of a unique-values layer ("other").
    static func of(_ paint: LayerPaint, otherLabel: String) -> LayerLegend {
        switch paint.renderer {
        case .simple:
            return single
        case let .uniqueValues(field, categories):
            if field.isEmpty || categories.isEmpty { return single }
            return LayerLegend(field: field, classes: categories.map { LegendClass(color: $0.color, label: $0.value.isEmpty ? "(empty)" : $0.value) }
                               + [LegendClass(color: nil, label: otherLabel)])
        case let .classBreaks(field, stops, colors):
            guard !field.isEmpty, let n = WebMapStyles.normalizeClassBreaks(stops: stops, colors: colors) else { return single }
            let last = n.colors.count - 1
            return LayerLegend(field: field, classes: n.colors.enumerated().map { i, color in
                let label: String
                if i == 0 { label = "< \(num(n.stops[0]))" }
                else if i == last { label = "\u{2265} \(num(n.stops[n.stops.count - 1]))" }
                else { label = "\(num(n.stops[i - 1])) to < \(num(n.stops[i]))" }
                return LegendClass(color: color, label: label)
            })
        case let .timeBins(field, boundaries, binColors, _):
            if field.isEmpty || boundaries.isEmpty || binColors.count != boundaries.count + 1 { return single }
            let last = binColors.count - 1
            return LayerLegend(field: field, classes: binColors.enumerated().map { i, color in
                let label: String
                if i == 0 { label = "< \(boundaries[0])" }
                else if i == last { label = "\u{2265} \(boundaries[boundaries.count - 1])" }
                else { label = "\(boundaries[i - 1]) to < \(boundaries[i])" }
                let named = i < paint.timeBinLabels.count ? paint.timeBinLabels[i] : ""
                return LegendClass(color: color, label: named.isEmpty ? label : named)
            })
        }
    }

    /// A number the way the web prints it: 10 not 10.0.
    private static func num(_ d: Double) -> String {
        d == d.rounded() && abs(d) < 1e15 ? String(Int64(d)) : String(d)
    }
}
