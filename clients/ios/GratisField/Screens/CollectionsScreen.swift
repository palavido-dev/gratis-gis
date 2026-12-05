// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Home. Slice I3 fills it with the portal's collections; until then it shows
/// the empty state and the entry points the Android header has (Outbox, Account).
struct CollectionsScreen: View {
    @EnvironmentObject private var router: AppRouter

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.s16) {
                Banner("collections_empty", tone: .info, systemImage: "tray")
            }
            .padding(Spacing.gutter)
        }
        .background(Contour.surface0)
        .navigationTitle("screen_collections")
        .toolbar {
            ToolbarItemGroup(placement: .navigationBarTrailing) {
                Button { router.push(.outbox) } label: {
                    Image(systemName: "tray.and.arrow.up")
                }
                .accessibilityLabel(Text("screen_outbox"))
                Button { router.push(.account) } label: {
                    Image(systemName: "person.crop.circle")
                }
                .accessibilityLabel(Text("collections_account"))
            }
        }
    }
}
