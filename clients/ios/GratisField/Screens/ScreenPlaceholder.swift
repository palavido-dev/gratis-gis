// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Stands in for a screen a later slice builds, so the navigation can be
/// exercised end to end on a phone before the screens exist.
struct ScreenPlaceholder: View {
    let titleKey: LocalizedStringKey
    var detail: String?

    var body: some View {
        VStack(spacing: Spacing.s12) {
            Image(systemName: "hammer").font(.largeTitle).foregroundStyle(Contour.muted).accessibilityHidden(true)
            Text("placeholder_body").font(FieldFont.body).foregroundStyle(Contour.ink)
            if let detail { Text(detail).font(FieldFont.caption).foregroundStyle(Contour.muted) }
        }
        .multilineTextAlignment(.center)
        .padding(Spacing.s24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Contour.surface0)
        .navigationTitle(titleKey)
        .navigationBarTitleDisplayMode(.inline)
    }
}
