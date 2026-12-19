// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// One tappable card per saved portal: its name, address and the account last used there.
/// Shared by the sign-in and account screens.
struct SavedPortalCards: View {
    let portals: [SavedPortal]
    let onPick: (SavedPortal) -> Void
    var onForget: ((SavedPortal) -> Void)?

    var body: some View {
        VStack(spacing: Spacing.s8) {
            ForEach(portals) { p in
                HStack(spacing: Spacing.s8) {
                    Button { onPick(p) } label: {
                        VStack(alignment: .leading, spacing: Spacing.s4) {
                            Text(verbatim: (p.name?.isEmpty == false ? p.name : nil) ?? p.host).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                            Text(verbatim: p.host).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                            if let u = p.username, !u.isEmpty { Text(verbatim: u).font(FieldFont.secondary).foregroundStyle(Contour.muted) }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .frame(minHeight: Spacing.touchTarget)
                    }
                    .buttonStyle(.plain)
                    .accessibilityIdentifier("saved.portal.\(p.host)")
                    if let onForget {
                        Button("account_portal_forget") { onForget(p) }
                            .font(FieldFont.secondary)
                            .accessibilityIdentifier("saved.forget.\(p.host)")
                    }
                }
                .padding(Spacing.s12)
                .background(Contour.surface1, in: RoundedRectangle(cornerRadius: Radius.md))
                .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.border, lineWidth: 1))
            }
        }
    }
}
