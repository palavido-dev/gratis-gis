// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Home (the PWA's catalog): a large title, the account button at the top and
/// the Outbox, then one row per collection. A collection on the device opens on
/// its map; the Manage chip opens its page (updates, offline areas, drafts).
/// Pull down to refresh. Signing out lives in Account.
struct CollectionsScreen: View {
    @EnvironmentObject private var router: AppRouter
    @EnvironmentObject private var list: CollectionsViewModel
    @EnvironmentObject private var app: AppModel
    @State private var pulls = 0
    @State private var unsent = 0
    @State private var unsentBy: [String: UnsentCounts] = [:]
    @State private var draftsBy: [String: Int] = [:]
    @State private var query = ""
    @State private var groupId: String?

    var body: some View {
        VStack(spacing: 0) {
            topRow
            Text("screen_collections").font(FieldFont.display).foregroundStyle(Contour.ink)
                .accessibilityAddTraits(.isHeader)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s4)
            if list.catalogue.offline {
                Banner(list.catalogue.keptLast ? LocalizedStringKey("collections_offline_last_list") : LocalizedStringKey("collections_offline_catalogue"), tone: .warn, icon: FieldIcons.cloudOff)
                    .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
            }
            if list.catalogue.authFailed {
                Banner(text: "collections_sign_in_again", tone: .danger, glyph: .lucide(FieldIcons.alertTriangle)) {
                    Button { Task { await app.signIn() } } label: { Text("signin_button") }
                        .font(FieldFont.secondary)
                        .accessibilityIdentifier("collections.sign_in_again")
                }
                    .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
            } else if let error = list.catalogue.error {
                Banner(verbatim: error, tone: .danger, icon: FieldIcons.alertTriangle)
                    .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
            }
            if !list.catalogue.collections.isEmpty { searchField }
            // Group chips: only the sharing groups the person is in that hold collections. A collection can be in
            // several, so this is a filter and not a grouping of the list (rows would repeat). All is the default.
            let group = list.catalogue.groups.first { $0.id == groupId }
            if !list.catalogue.groups.isEmpty && !list.catalogue.collections.isEmpty { groupChips(group) }
            let shown = CollectionSearch.filter(CollectionSearch.inGroup(list.catalogue.collections, ids: group.map { Set($0.itemIds) }), query: query)
            let reachable = !list.catalogue.offline && list.catalogue.error == nil
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if list.catalogue.collections.isEmpty && !list.busy {
                        Text("collections_empty").font(FieldFont.body).foregroundStyle(Contour.muted)
                            .padding(Spacing.gutter)
                    } else if shown.isEmpty && !list.busy {
                        Text("collections_search_none").font(FieldFont.body).foregroundStyle(Contour.muted)
                            .padding(Spacing.gutter)
                            .accessibilityIdentifier("collections.search.none")
                    }
                    ForEach(shown) { item in
                        CollectionCard(item: item, previews: list.previews, client: reachable ? app.client : nil, pulls: pulls, unsent: unsentBy[item.id], drafts: draftsBy[item.id] ?? 0,
                                       open: { router.push(item.opensTap ? .tap(collectionId: item.id) : item.opensMap(portalReachable: !list.catalogue.offline && list.catalogue.error == nil) ? .map(collectionId: item.id) : .collection(id: item.id)) },
                                       manage: { router.push(.collection(id: item.id)) },
                                       openSubmissions: { router.push(.submissions(collectionId: item.id)) },
                                       openOutbox: { router.push(.outbox) },
                                       openDrafts: { router.push(.collection(id: item.id, showDrafts: true)) })
                        Rectangle().fill(Contour.border).frame(height: 1)
                    }
                }
            }
            .refreshable {
                // The map pictures ask again too: one the portal could not draw earlier may be ready now.
                list.previews.refreshRequested()
                pulls += 1
                await list.reload()
            }
        }
        .background(Contour.surface0)
        .toolbar(.hidden, for: .navigationBar)
        .task {
            for await rows in await app.queuedRowsStream() {
                unsentBy = UnsentCounts.byCollection(rows)
            }
        }
        // The badge counts rows still to send and records whose photos still wait, as Android's does.
        .task { for await total in await app.unsentTotalStream() { unsent = total } }
        .task { await list.reload() }
        // Drafts change while other screens are open and while this one shows: follow them.
        .task { for await counts in await app.draftCountsStream() { draftsBy = counts } }
    }

    /// Search by name, tag or description. It works on the list as it stands, so it works offline too.
    private var searchField: some View {
        HStack(spacing: Spacing.s8) {
            FieldIcon(FieldIcons.search, size: 20).foregroundStyle(Contour.muted)
            TextField(String(localized: "collections_search"), text: $query)
                .font(FieldFont.body).foregroundStyle(Contour.ink)
                .textInputAutocapitalization(.never).autocorrectionDisabled()
                .submitLabel(.search)
                .accessibilityIdentifier("collections.search")
            if !query.isEmpty {
                Button { query = "" } label: {
                    FieldIcon(FieldIcons.x, size: 20).foregroundStyle(Contour.muted)
                        .frame(width: Spacing.touchTarget, height: Spacing.touchTarget)
                }
                .accessibilityLabel(Text("collections_search_clear"))
                .accessibilityIdentifier("collections.search.clear")
            }
        }
        .padding(.horizontal, Spacing.s12)
        // Same box as Android's outlined text field: 56 pt tall, 4 pt corners.
        .frame(minHeight: 56)
        .background(Contour.surface0, in: RoundedRectangle(cornerRadius: 4))
        .overlay(RoundedRectangle(cornerRadius: 4).stroke(Contour.border, lineWidth: 1))
        .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
    }

    /// A 36 pt capsule per group, filled with the accent colour when it is the one chosen, same as Android.
    private func groupChips(_ chosen: CollectionGroup?) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Spacing.s8) {
                chip(Text("collections_group_all"), selected: chosen == nil, id: "collections.group.all") { groupId = nil }
                ForEach(list.catalogue.groups) { g in
                    chip(Text(verbatim: g.title), selected: chosen?.id == g.id, id: "collections.group.\(g.id)") { groupId = g.id }
                }
            }
            .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s4)
        }
    }

    private func chip(_ label: Text, selected: Bool, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            label.font(FieldFont.body.weight(.semibold)).lineLimit(1)
                .foregroundStyle(selected ? Contour.accentInk : Contour.ink)
                .padding(.horizontal, Spacing.s16).frame(height: 36)
                .background(selected ? Contour.accent : Contour.surface0, in: Capsule())
                .overlay(Capsule().stroke(selected ? Contour.accent : Contour.border, lineWidth: 1))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? AccessibilityTraits([.isButton, .isSelected]) : .isButton)
        .accessibilityIdentifier(id)
    }

    /// The account button at the left and the Outbox at the right, as on Android (28 pt icons in 48 pt targets).
    private var topRow: some View {
        HStack {
            Button { router.push(.account) } label: {
                FieldIcon(FieldIcons.account, size: 28).foregroundStyle(Contour.accent)
                    .frame(width: Spacing.touchTarget, height: Spacing.touchTarget)
            }
            .accessibilityLabel(Text("collections_account"))
            Spacer()
            Button { router.push(.outbox) } label: {
                FieldIcon(FieldIcons.cloudUpload, size: 28).foregroundStyle(Contour.accent)
                    .frame(width: Spacing.touchTarget, height: Spacing.touchTarget)
                    .overlay(alignment: .topTrailing) {
                        if unsent > 0 {
                            Text(verbatim: String(unsent)).font(FieldFont.caption.weight(.bold)).foregroundStyle(.white)
                                .padding(.horizontal, 6).frame(minWidth: 18, minHeight: 18)
                                .background(Contour.danger, in: Capsule())
                                .offset(x: -2, y: 4)
                                .accessibilityHidden(true)
                        }
                    }
            }
            .accessibilityLabel(Text("screen_outbox"))
            .accessibilityValue(Text(verbatim: unsent > 0 ? String(unsent) : ""))
        }
        .padding(.horizontal, Spacing.s4)
    }
}

/// One collection as a card, like the PWA's catalog: a tile with a status dot
/// (green on this device, grey not), the title large, the state in words and a
/// Manage chip, and a chevron. The whole card opens the collection.
private struct CollectionCard: View {
    let item: CollectionSummary
    let previews: CollectionPreviews
    /// The portal client while it can be reached (a fresh picture is fetched); nil offline (the one on the phone shows).
    let client: PortalClient?
    /// Pulls to refresh so far; a new one makes the picture ask again.
    let pulls: Int
    /// What of this collection's work is still on the phone, if anything.
    let unsent: UnsentCounts?
    /// Drafts started on this collection and not finished.
    let drafts: Int
    /// The collection's map: what is on the phone at once, then a fresh one when there is a connection.
    @State private var thumb: CollectionPicture?
    let open: () -> Void
    let manage: () -> Void
    let openSubmissions: () -> Void
    let openOutbox: () -> Void
    let openDrafts: () -> Void

    var body: some View {
        HStack(spacing: Spacing.s16) {
            ZStack(alignment: .bottomTrailing) {
                RoundedRectangle(cornerRadius: Radius.md).fill(Contour.surface2)
                    .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(Contour.border, lineWidth: 1))
                    .overlay {
                        // The collection's map when the portal could draw one; the icon tile when not (form-only, no basemap, older portal).
                        if let thumb {
                            Image(uiImage: thumb.image).resizable().scaledToFill().frame(width: 96, height: 64)
                                .overlay(alignment: .bottomLeading) {
                                    // The basemap's credit line (the OpenStreetMap tile policy asks for it on the picture), small in the corner.
                                    if !thumb.attribution.isEmpty {
                                        Text(verbatim: thumb.attribution).font(.system(size: 9)).foregroundStyle(Color.black.opacity(0.75))
                                            .lineLimit(1).padding(.horizontal, 3).frame(maxWidth: 80, alignment: .leading)
                                            .background(Color.white.opacity(0.7), in: UnevenRoundedRectangle(topTrailingRadius: 4))
                                            .accessibilityIdentifier("collections.thumb.attribution")
                                    }
                                }
                                .clipShape(RoundedRectangle(cornerRadius: Radius.md))
                                .accessibilityIdentifier("collections.thumb.image")
                        } else {
                            FieldIcon(FieldIcons.clipboardList, size: 28).foregroundStyle(Contour.accent)
                        }
                    }
                    .frame(width: 96, height: 64)
                Circle().fill(Contour.surface0).frame(width: 16, height: 16)
                    .overlay(Circle().fill(item.downloaded ? Contour.success : Contour.muted.opacity(0.5)).padding(2))
                    .offset(x: 4, y: 4)
            }
            .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: Spacing.s8) {
                Text(item.title).font(FieldFont.title).foregroundStyle(Contour.ink).lineLimit(2)
                // Like Android's FlowRow: each chip stays on one line; a chip that does not fit drops to the next row.
                ChipFlow(spacing: Spacing.s8) {
                    StatusChip(text: item.downloaded ? "collections_state_on" : "collections_state_off",
                               tone: item.downloaded ? .success : .neutral,
                               icon: item.downloaded ? FieldIcons.check : FieldIcons.cloudOff)
                    Button(action: manage) {
                        StatusChip(text: "collections_manage_chip", tone: .neutral, icon: FieldIcons.layers)
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text("collections_manage"))
                    // A utility network is traced from this collection's map (More, Trace).
                    if CollectionNetwork.id(dataJson: item.dataJson) != nil {
                        StatusChip(text: "collections_network_chip", tone: .neutral, icon: FieldIcons.navigation)
                            .accessibilityIdentifier("collections.network")
                    }
                    // A form-first collection lists what this phone saved.
                    if item.entry == .form {
                        Button(action: openSubmissions) {
                            StatusChip(text: "submissions_chip", tone: .neutral, icon: FieldIcons.clipboardList)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text("submissions_title"))
                        .accessibilityIdentifier("collections.submissions")
                    }
                    // Unsent edits, as the web card's "Sync N" chip: amber when something needs the person.
                    if let unsent, unsent.total > 0 {
                        let count = String.localizedStringWithFormat(NSLocalizedString("collections_unsent", comment: ""), unsent.total)
                        Button(action: openOutbox) {
                            StatusChip(text: "", tone: unsent.refused > 0 ? .warn : .info, icon: FieldIcons.cloudUpload, verbatim: count)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text(verbatim: unsent.refused > 0
                            ? String(format: String(localized: "collections_unsent_open_needs_you"), count, unsent.refused)
                            : String(format: String(localized: "collections_unsent_open"), count)))
                        .accessibilityIdentifier("collections.unsent")
                    }
                    // Drafts waiting on this collection open its drafts list.
                    if drafts > 0 {
                        let label = String.localizedStringWithFormat(NSLocalizedString("collections_drafts", comment: ""), drafts)
                        Button(action: openDrafts) {
                            StatusChip(text: "", tone: .neutral, icon: FieldIcons.pencil, verbatim: label)
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text(verbatim: String(format: String(localized: "collections_drafts_open"), label)))
                        .accessibilityIdentifier("collections.drafts")
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            FieldIcon(FieldIcons.chevronRight).foregroundStyle(Contour.muted)
        }
        .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s12)
        .contentShape(Rectangle())
        .onTapGesture(perform: open)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isButton)
        .accessibilityIdentifier("collections.item")
        .task(id: item.id + (item.updatedAt ?? "") + (client == nil ? "off" : "on") + String(pulls)) {
            thumb = await previews.cached(item.id)
            thumb = await previews.load(item, client: client)
        }
    }
}
