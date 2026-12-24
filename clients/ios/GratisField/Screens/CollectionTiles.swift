// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// One tile on a collection page. `action` makes it a button: it gets a chevron and says where it goes (`hint`);
/// without one the tile is only information and looks like it. `value` is the big count, `detail` a line under the
/// title, `attention` a short word in the warning colour when something needs the person.
struct CollectionTileSpec: Identifiable {
    let id: String
    let title: String
    let icon: String
    var value: Int?
    var detail: String?
    var attention: String?
    var hint: String?
    var action: (() -> Void)?
    /// What VoiceOver says for the whole tile: the count and the state are in it.
    let spoken: String
}

/// Two columns, or one when the text is large enough that a title would have to be cut to fit half the width.
struct CollectionTileGrid: View {
    let tiles: [CollectionTileSpec]
    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        let columns = typeSize.isAccessibilitySize ? 1 : 2
        let rows = stride(from: 0, to: tiles.count, by: columns).map { Array(tiles[$0 ..< min($0 + columns, tiles.count)]) }
        Grid(horizontalSpacing: Spacing.s12, verticalSpacing: Spacing.s12) {
            ForEach(rows.indices, id: \.self) { r in
                GridRow {
                    ForEach(rows[r]) { tile in
                        // A last tile left alone in its row takes the whole row, not half of it.
                        CollectionTile(spec: tile)
                            .frame(maxHeight: .infinity)
                            .gridCellColumns(rows[r].count == 1 && columns == 2 ? 2 : 1)
                    }
                }
            }
        }
    }
}

struct CollectionTile: View {
    let spec: CollectionTileSpec

    var body: some View {
        if let action = spec.action {
            Button(action: action) { card }
                .buttonStyle(.plain)
                .accessibilityLabel(Text(verbatim: spec.spoken))
                .accessibilityHint(Text(verbatim: spec.hint ?? ""))
                .accessibilityIdentifier(spec.id)
        } else {
            card
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(Text(verbatim: spec.spoken))
                .accessibilityIdentifier(spec.id)
        }
    }

    private var card: some View {
        let tappable = spec.action != nil
        return VStack(alignment: .leading, spacing: Spacing.s8) {
            HStack(alignment: .top) {
                FieldIcon(spec.icon, size: 24).foregroundStyle(tappable || spec.value == nil ? Contour.accent : Contour.muted)
                Spacer(minLength: 0)
                if tappable { FieldIcon(FieldIcons.chevronRight, size: 20).foregroundStyle(Contour.muted) }
            }
            .accessibilityHidden(true)
            Spacer(minLength: 0)
            if let value = spec.value {
                Text(verbatim: String(value)).font(FieldFont.headline).foregroundStyle(value == 0 ? Contour.muted : Contour.ink)
            }
            Text(verbatim: spec.title).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                .fixedSize(horizontal: false, vertical: true)
            if let detail = spec.detail {
                Text(verbatim: detail).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if let attention = spec.attention {
                Text(verbatim: attention).font(FieldFont.label).foregroundStyle(Contour.warn)
            }
        }
        .padding(Spacing.s12)
        .frame(maxWidth: .infinity, minHeight: 112, maxHeight: .infinity, alignment: .topLeading)
        .background(Contour.surface1, in: RoundedRectangle(cornerRadius: Radius.lg))
        .overlay(RoundedRectangle(cornerRadius: Radius.lg).stroke(spec.attention != nil ? Contour.warn : Contour.border, lineWidth: 1))
        .contentShape(RoundedRectangle(cornerRadius: Radius.lg))
    }
}
