// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// One collection's page: its state, and (slice I4) download, update, offline
/// areas and drafts.
struct CollectionScreen: View {
    let collectionId: String
    @EnvironmentObject private var list: CollectionsViewModel

    var body: some View {
        let item = list.collection(id: collectionId)
        VStack(alignment: .leading, spacing: Spacing.s16) {
            if let item {
                Text(item.title).font(FieldFont.headline).foregroundStyle(Contour.ink)
                Text(item.downloaded ? "collections_downloaded" : "collection_not_downloaded")
                    .font(FieldFont.body).foregroundStyle(Contour.muted)
            }
            Banner("placeholder_body", tone: .info, systemImage: "hammer")
            Spacer()
        }
        .padding(Spacing.gutter)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Contour.surface0)
        .navigationTitle("screen_collections")
        .navigationBarTitleDisplayMode(.inline)
    }
}
