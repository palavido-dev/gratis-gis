// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Shown instead of the app when the on-device database cannot be opened. Carrying on would
/// lose downloaded collections and unsent edits, so there is no way past this screen.
/// The text is English only: it is a last-resort message and has no Android string to share.
struct StorageErrorView: View {
    let problem: String

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s16) {
            Image(systemName: "externaldrive.badge.exclamationmark").font(.largeTitle).foregroundStyle(Contour.danger)
            Text(verbatim: "GratisGIS Field cannot open its storage on this device.").font(FieldFont.title)
            Text(verbatim: "Free some space, restart the app, and try again. If it keeps happening, reinstall the app. Nothing is read or sent until storage works.")
                .font(FieldFont.body).foregroundStyle(Contour.muted)
            Text(verbatim: problem).font(FieldFont.secondary).foregroundStyle(Contour.muted).textSelection(.enabled)
        }
        .padding(Spacing.gutter)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Contour.surface0.ignoresSafeArea())
    }
}
