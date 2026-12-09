// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The record's map symbol, small: the dot, line or shape in the colours the map draws it in (Android `SymbolSwatch`).
struct SymbolSwatch: View {
    let symbol: RecordSymbol?

    var body: some View {
        let color = Color(uiColor: symbol.flatMap { CssColor.parse($0.color) } ?? UIColor(red: 0.54, green: 0.56, blue: 0.60, alpha: 1))
        let stroke = Color(uiColor: symbol.flatMap { CssColor.parse($0.strokeColor) } ?? .white)
        let fillAlpha = min(max(symbol?.fillOpacity ?? 1, 0.15), 1)
        Canvas { ctx, size in
            let w = size.width
            switch symbol?.kind ?? .point {
            case .point:
                let r = w * 0.42
                let rect = CGRect(x: w / 2 - r, y: size.height / 2 - r, width: r * 2, height: r * 2)
                ctx.fill(Path(ellipseIn: rect), with: .color(stroke))
                ctx.fill(Path(ellipseIn: rect.insetBy(dx: 2.5, dy: 2.5)), with: .color(color))
            case .line:
                var p = Path()
                p.move(to: CGPoint(x: w * 0.1, y: size.height / 2 + 5))
                p.addLine(to: CGPoint(x: w * 0.9, y: size.height / 2 - 5))
                ctx.stroke(p, with: .color(color), style: StrokeStyle(lineWidth: 4, lineCap: .round))
            case .polygon:
                let inset = w * 0.12
                let rect = CGRect(x: inset, y: inset, width: w - inset * 2, height: size.height - inset * 2)
                let shape = Path(roundedRect: rect, cornerRadius: 4)
                ctx.fill(shape, with: .color(color.opacity(fillAlpha)))
                ctx.stroke(shape, with: .color(stroke), lineWidth: 2)
            }
        }
        .frame(width: 28, height: 28)
        .accessibilityHidden(true)
    }
}

/// "All" plus one chip per layer, for a list whose rows come from more than one layer. Shown only then.
struct LayerFilterChips: View {
    let layers: [(id: String, label: String)]
    @Binding var selected: String?

    var body: some View {
        if layers.count >= 2 {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: Spacing.s8) {
                    chip(label: Text("submissions_filter_all"), on: selected == nil) { selected = nil }
                    ForEach(layers, id: \.id) { l in
                        chip(label: Text(verbatim: l.label), on: selected == l.id) { selected = selected == l.id ? nil : l.id }
                    }
                }
                .padding(.horizontal, Spacing.gutter)
            }
            .padding(.vertical, Spacing.s8)
            .accessibilityIdentifier("recent.layer_filter")
        }
    }

    private func chip(label: Text, on: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            label.font(FieldFont.secondary).lineLimit(1)
                .foregroundStyle(on ? Contour.surface1 : Contour.ink)
                .padding(.horizontal, Spacing.s12).frame(minHeight: 36)
                .background(Capsule().fill(on ? Contour.ink : Contour.surface2))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
    }
}
