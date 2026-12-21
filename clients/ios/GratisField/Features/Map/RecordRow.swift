// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// One button under a picked row: Zoom, Details, Navigate.
struct RecordRowAction {
    let key: String
    let id: String
    let run: () -> Void
}

/// One record of a list on the map: its symbol, its title, its first answers and, when it is picked, the actions that
/// act on it. The records-in-view list and the "What is here" list both draw their rows with this, so the two look and
/// behave alike. The caller says what sits at the right (a distance), what is shown under the answers (the layer's
/// name) and which actions a picked row offers.
struct RecordRow: View {
    let symbol: RecordSymbol?
    let title: String
    let extras: [String]
    var layerName: String?
    var trailing: String?
    var trailingId: String?
    let picked: Bool
    /// The accessibility id of the row's own button (the actions have their own).
    var rowId: String?
    let onPick: () -> Void
    var actions: [RecordRowAction] = []

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button(action: onPick) {
                HStack(spacing: Spacing.s12) {
                    SymbolSwatch(symbol: symbol).frame(width: 28, height: 28)
                    VStack(alignment: .leading, spacing: Spacing.s4) {
                        Text(verbatim: title).font(FieldFont.body).foregroundStyle(Contour.ink).lineLimit(2)
                        if !extras.isEmpty {
                            Text(verbatim: extras.joined(separator: "  ·  ")).font(FieldFont.secondary)
                                .foregroundStyle(Contour.muted).lineLimit(2)
                        }
                        if let layerName {
                            Text(verbatim: layerName).font(FieldFont.secondary).foregroundStyle(Contour.muted).lineLimit(1)
                        }
                    }
                    Spacer(minLength: Spacing.s8)
                    if let trailing {
                        Text(verbatim: trailing).font(FieldFont.label).foregroundStyle(Contour.muted)
                            .accessibilityIdentifier(trailingId ?? "")
                    }
                }
                .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
                .frame(minHeight: 64)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityAddTraits(picked ? .isSelected : [])
            .accessibilityIdentifier(rowId ?? "")
            if picked && !actions.isEmpty {
                HStack(spacing: Spacing.s8) {
                    ForEach(actions, id: \.id) { a in
                        Button(action: a.run) {
                            Text(LocalizedStringKey(a.key)).font(FieldFont.label).foregroundStyle(Contour.accent).lineLimit(1)
                                .frame(maxWidth: .infinity, minHeight: Spacing.touchTarget)
                                .background(Contour.surface1, in: RoundedRectangle(cornerRadius: Radius.md))
                                .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.border, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .accessibilityIdentifier(a.id)
                    }
                }
                .padding(.horizontal, Spacing.gutter).padding(.bottom, Spacing.s12)
            }
        }
        .background(picked ? Contour.surface2 : Color.clear)
    }
}
