// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI
import UIKit

/// One legend mark in the layer's geometry: a dot, a stripe or a square. A nil colour is the dashed "other" mark.
struct LegendMark: View {
    let kind: GeometryKind
    let color: String?

    var body: some View {
        let fill = color.map { Color(CssColor.colour($0)) } ?? Color(uiColor: .systemGray3)
        let edge = color == nil ? Color(uiColor: .systemGray) : Color.black.opacity(0.2)
        switch kind {
        case .point:
            Circle().fill(fill).overlay(Circle().stroke(edge, lineWidth: 1)).frame(width: 14, height: 14)
        case .line:
            Capsule().fill(fill).frame(width: 16, height: 4)
        case .polygon:
            RoundedRectangle(cornerRadius: 2).fill(fill).overlay(RoundedRectangle(cornerRadius: 2).stroke(edge, lineWidth: 1))
                .frame(width: 14, height: 14)
        }
    }
}

/// The mark that leads a layer's name: its one symbol, or for a classed layer the first few class colours side by side.
struct LayerLeadMark: View {
    let spec: MapLayerSpec
    let legend: LayerLegend

    var body: some View {
        if legend.classes.isEmpty {
            LegendMark(kind: spec.kind, color: spec.paint.swatchColor(spec.kind))
        } else {
            HStack(spacing: 1) {
                ForEach(Array(legend.classes.compactMap(\.color).prefix(3).enumerated()), id: \.offset) { _, c in
                    RoundedRectangle(cornerRadius: 1).fill(Color(CssColor.colour(c))).frame(width: 5, height: 14)
                }
            }
        }
    }
}

/// A classed layer's classes under its name, one row each; a long list folds behind "Show all".
struct LayerLegendRows: View {
    let spec: MapLayerSpec
    let legend: LayerLegend
    @State private var all = false

    var body: some View {
        if !legend.classes.isEmpty {
            let folded = legend.classes.count > LayerLegend.collapsedRows + 1
            let shown = folded && !all ? Array(legend.classes.prefix(LayerLegend.collapsedRows)) : legend.classes
            let other = spec.paint.swatchColor(spec.kind)
            VStack(alignment: .leading, spacing: Spacing.s4) {
                if let field = legend.field {
                    Text(verbatim: String(format: String(localized: "map_legend_by"), field).uppercased())
                        .font(FieldFont.caption).foregroundStyle(Contour.muted)
                }
                ForEach(Array(shown.enumerated()), id: \.offset) { _, c in
                    HStack(spacing: Spacing.s8) {
                        LegendMark(kind: spec.kind, color: c.color ?? other).accessibilityHidden(true)
                        Text(verbatim: c.label).font(FieldFont.secondary).foregroundStyle(Contour.ink).lineLimit(1)
                    }
                    .frame(minHeight: 24, alignment: .leading)
                    .accessibilityElement(children: .combine)
                }
                if folded {
                    Button {
                        all.toggle()
                    } label: {
                        Text(verbatim: all ? String(localized: "map_legend_show_fewer")
                             : String(format: String(localized: "map_legend_show_all"), legend.classes.count))
                            .font(FieldFont.label)
                    }
                    .buttonStyle(.borderless)
                    .frame(minHeight: 44, alignment: .leading)
                    .accessibilityIdentifier("map.layer_legend_toggle.\(spec.layerKey)")
                }
            }
            .accessibilityIdentifier("map.layer_legend.\(spec.layerKey)")
        }
    }
}
