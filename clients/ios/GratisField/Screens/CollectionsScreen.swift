// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Home (the PWA's catalog): a large title, the account button at the top and
/// the Outbox, then one row per collection. A collection on the device opens on
/// its map; the Manage chip opens its page (updates, offline areas, drafts).
/// Pull down to refresh. Signing out lives in Account.
struct CollectionsScreen: View {
    @EnvironmentObject private var router: AppRouter
    @EnvironmentObject private var list: CollectionsViewModel

    var body: some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 0) {
                if list.catalogue.offline {
                    Banner("collections_offline_catalogue", tone: .warn, systemImage: "icloud.slash")
                        .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
                }
                if let error = list.catalogue.error {
                    Banner(LocalizedStringKey(error), tone: .danger, systemImage: "exclamationmark.triangle")
                        .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
                }
                if list.catalogue.collections.isEmpty && !list.busy {
                    Text("collections_empty").font(FieldFont.body).foregroundStyle(Contour.muted)
                        .padding(Spacing.gutter)
                }
                ForEach(list.catalogue.collections) { item in
                    CollectionCard(item: item,
                                   open: { router.push(item.downloaded ? .map(collectionId: item.id) : .collection(id: item.id)) },
                                   manage: { router.push(.collection(id: item.id)) })
                    Divider().overlay(Contour.border)
                }
            }
        }
        .refreshable { await list.reload() }
        .background(Contour.surface0)
        .navigationTitle("screen_collections")
        .toolbar {
            ToolbarItem(placement: .navigationBarLeading) {
                Button { router.push(.account) } label: { Image(systemName: "person.crop.circle") }
                    .accessibilityLabel(Text("collections_account"))
            }
            ToolbarItem(placement: .navigationBarTrailing) {
                Button { router.push(.outbox) } label: { Image(systemName: "tray.and.arrow.up") }
                    .accessibilityLabel(Text("screen_outbox"))
            }
        }
        .task { await list.reload() }
    }
}

/// One collection as a card, like the PWA's catalog: a tile with a status dot
/// (green on this device, grey not), the title large, the state in words and a
/// Manage chip, and a chevron. The whole card opens the collection.
private struct CollectionCard: View {
    let item: CollectionSummary
    let open: () -> Void
    let manage: () -> Void

    var body: some View {
        HStack(spacing: Spacing.s16) {
            ZStack(alignment: .bottomTrailing) {
                RoundedRectangle(cornerRadius: Radius.md).fill(Contour.surface2)
                    .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.border, lineWidth: 1))
                    .overlay(Image(systemName: "list.clipboard").font(.title2).foregroundStyle(Contour.accent))
                    .frame(width: 96, height: 64)
                Circle().fill(Contour.surface0).frame(width: 16, height: 16)
                    .overlay(Circle().fill(item.downloaded ? Contour.success : Contour.muted.opacity(0.5)).padding(2))
                    .offset(x: 4, y: 4)
            }
            .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Spacing.s8) {
                Text(item.title).font(FieldFont.title).foregroundStyle(Contour.ink).lineLimit(2)
                HStack(spacing: Spacing.s8) {
                    StatusChip(text: item.downloaded ? "collections_state_on" : "collections_state_off",
                               tone: item.downloaded ? .success : .neutral,
                               systemImage: item.downloaded ? "checkmark" : "icloud.slash")
                    Button(action: manage) {
                        StatusChip(text: "collections_manage_chip", tone: .neutral, systemImage: "square.3.layers.3d")
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text("collections_manage"))
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            Image(systemName: "chevron.right").foregroundStyle(Contour.muted).accessibilityHidden(true)
        }
        .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s12)
        .contentShape(Rectangle())
        .onTapGesture(perform: open)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("collections.item")
    }
}
