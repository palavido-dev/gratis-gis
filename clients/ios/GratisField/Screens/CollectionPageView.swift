// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Everything the collection page draws, as plain values, so the page can be shown in every state without a portal
/// (the UI test gallery does) and the real screen only has to fill this in.
struct CollectionPageState: Equatable {
    var title = ""
    /// The owner's description of the collection, when there is one.
    var description: String?
    var online = true
    /// A form-first collection starts a new record from here; a map collection opens its map.
    var formFirst = false
    var hasMap = true
    var downloaded = false
    var running = false
    var preparing = false
    /// The layers are on the phone (downloaded, or only prepared for live capture).
    var hasLayers = true
    var canAdd = true
    /// One button per table that takes records ("New survey" for the only one).
    var targetLabels: [String] = []
    var toSend = 0
    /// Of those, how many failed or need the person.
    var needYou = 0
    var drafts = 0
    var refusedPhotos = 0
    var tapMode = false
    /// The line under "On this phone": counts and date, progress, or why nothing is there yet.
    var phoneDetail = ""
    var startError: String?
    var removeBusy = false
}

struct CollectionPageActions {
    var newRecord: (Int) -> Void = { _ in }
    var startOnline: () -> Void = {}
    var openMap: () -> Void = {}
    var openOutbox: () -> Void = {}
    var showDrafts: () -> Void = {}
    var openSubmissions: () -> Void = {}
    var openOfflineAreas: () -> Void = {}
    var openTap: () -> Void = {}
    var download: () -> Void = {}
    var remove: () -> Void = {}
}

/// One collection's page: the name once, the notices, the one filled button, the tiles, what is on the phone, and
/// the button that changes it. `extras` sit between that and Remove (download failures, shortfalls).
struct CollectionPageView<Extras: View>: View {
    let state: CollectionPageState
    let actions: CollectionPageActions
    @ViewBuilder var extras: () -> Extras

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s12) {
            // The name, once, as wide as it needs: it wraps, it is never cut. The bar above has only Back.
            Text(verbatim: state.title).font(FieldFont.headline).foregroundStyle(Contour.ink)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, Spacing.s8)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("collection.title")
            if let text = state.description?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                CollectionDescription(text: text)
            }
            notices
            primaryAction
            CollectionTileGrid(tiles: tiles)
            phoneSection
            extras()
            if state.downloaded {
                // Quiet and apart, in the danger colour: it deletes the copy (and any work not yet sent), so it is
                // not next to the buttons a wet thumb reaches for.
                Button(role: .destructive, action: actions.remove) {
                    Text("collection_remove").frame(maxWidth: .infinity, minHeight: 56)
                }
                .disabled(state.removeBusy || state.running)
                .padding(.top, Spacing.s16)
                .accessibilityIdentifier("collection.remove")
            }
        }
    }

    /// What the person must know before they act: offline, photos the portal refused, no right to add.
    @ViewBuilder
    private var notices: some View {
        if !state.online {
            Banner("collection_notice_offline", tone: .warn, icon: FieldIcons.cloudOff)
                .accessibilityIdentifier("collection.notice.offline")
        }
        if state.refusedPhotos > 0 {
            Button(action: actions.openOutbox) {
                Banner(verbatim: String.localizedStringWithFormat(NSLocalizedString("collection_notice_refused", comment: ""), state.refusedPhotos),
                       tone: .danger, icon: FieldIcons.alertTriangle)
            }
            .buttonStyle(.plain)
            .accessibilityHint(Text("collection_notice_open_outbox"))
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("collection.notice.refused")
        }
        if state.hasLayers && !state.canAdd {
            Banner("collection_notice_no_add", tone: .info, icon: FieldIcons.circleSlash)
                .accessibilityIdentifier("collection.notice.no_add")
        }
        if let startError = state.startError { Banner(verbatim: startError, tone: .danger, icon: FieldIcons.alertTriangle) }
    }

    /// The one filled button on the page.
    @ViewBuilder
    private var primaryAction: some View {
        if state.formFirst {
            if !state.targetLabels.isEmpty {
                ForEach(Array(state.targetLabels.enumerated()), id: \.offset) { index, label in
                    Button { actions.newRecord(index) } label: {
                        Label { Group {
                            if state.targetLabels.count == 1 { Text("collection_new_survey") }
                            else { Text(verbatim: String(format: String(localized: "collection_new_named"), label)) }
                        } } icon: { FieldIcon(FieldIcons.plus, size: 20) }
                    }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(state.running && !state.downloaded)
                    .accessibilityIdentifier("collection.new_record")
                }
            } else if !state.hasLayers {
                // Nothing on the device to fill in yet: one tap fetches the forms (no records, no map) and opens the form.
                Button(action: actions.startOnline) {
                    Label { Text("collection_new_survey") } icon: { FieldIcon(FieldIcons.plus, size: 20) }
                }
                    .buttonStyle(PrimaryButtonStyle())
                    .disabled(state.preparing || !state.online)
                    .accessibilityIdentifier("collection.start_online")
                if !state.online { Text("collection_open_online_needs_connection").font(FieldFont.caption).foregroundStyle(Contour.muted) }
                if state.preparing { ProgressView() }
            }
        } else {
            // A collection with a map opens on it: from the phone's copy, or live from the portal when there is none.
            Button(action: actions.openMap) {
                Label { Text(state.downloaded ? "collection_open_map" : "collection_open_online") } icon: { FieldIcon(FieldIcons.map, size: 20) }
            }
            .buttonStyle(PrimaryButtonStyle())
            .disabled(state.running || (!state.downloaded && !state.online))
            .accessibilityIdentifier(state.downloaded ? "collection.open_map" : "collection.open_online")
            if !state.downloaded {
                if !state.online { Text("collection_open_online_needs_connection").font(FieldFont.caption).foregroundStyle(Contour.muted) }
                Text("collection_open_map_needs_download").font(FieldFont.caption).foregroundStyle(Contour.muted)
            }
        }
    }

    /// The tiles: what is waiting, and where to go next. A tile that goes nowhere has no chevron.
    private var tiles: [CollectionTileSpec] {
        let toSendTitle = String(localized: "collection_tile_to_send")
        let draftsTitle = String(localized: "collection_drafts_title")
        let attention = String(localized: "collection_tile_attention")
        func said(_ title: String, _ value: Int) -> String { String(format: String(localized: "collection_tile_a11y"), title, String(value)) }
        var out: [CollectionTileSpec] = []
        out.append(CollectionTileSpec(
            id: "collection.tile.to_send", title: toSendTitle, icon: FieldIcons.cloudUpload, value: state.toSend,
            attention: state.needYou > 0 ? attention : nil,
            hint: state.toSend > 0 ? String(localized: "collection_hint_outbox") : nil,
            action: state.toSend > 0 ? actions.openOutbox : nil,
            spoken: [said(toSendTitle, state.toSend), state.needYou > 0 ? attention : nil].compactMap { $0 }.joined(separator: ". ")))
        out.append(CollectionTileSpec(
            id: "collection.drafts", title: draftsTitle, icon: FieldIcons.pencil, value: state.drafts,
            hint: state.drafts > 0 ? String(localized: "collection_hint_drafts") : nil,
            action: state.drafts > 0 ? actions.showDrafts : nil,
            spoken: said(draftsTitle, state.drafts)))
        let submissions = String(localized: "submissions_title")
        out.append(CollectionTileSpec(
            id: "collection.submissions", title: submissions, icon: FieldIcons.listChecks,
            hint: String(localized: "collection_hint_submissions"), action: actions.openSubmissions, spoken: submissions))
        if state.formFirst && state.hasMap {
            let title = String(localized: "collection_open_map")
            let reachable = state.downloaded || state.online
            out.append(CollectionTileSpec(
                id: "collection.open_map", title: title, icon: FieldIcons.map,
                hint: reachable ? String(localized: "collection_hint_map") : nil,
                action: reachable ? actions.openMap : nil, spoken: title))
        }
        if state.hasMap {
            let title = String(localized: "offline_areas_title")
            out.append(CollectionTileSpec(
                id: "collection.offline_areas", title: title, icon: FieldIcons.cloudDownload,
                hint: String(localized: "collection_hint_offline_areas"), action: actions.openOfflineAreas, spoken: title))
        }
        if state.tapMode {
            let title = String(localized: "tap_open")
            out.append(CollectionTileSpec(
                id: "collection.open_tap", title: title, icon: FieldIcons.crosshair,
                hint: String(localized: "collection_hint_tap"), action: actions.openTap, spoken: title))
        }
        return out
    }

    /// What is on the phone: information, then the one button that changes it.
    @ViewBuilder
    private var phoneSection: some View {
        let title = String(localized: state.running ? "collection_tile_downloading" : state.downloaded ? "collection_tile_on_phone" : "collection_tile_not_on_phone")
        CollectionTile(spec: CollectionTileSpec(
            id: "collection.status", title: title, icon: state.running ? FieldIcons.cloudDownload : state.downloaded ? FieldIcons.check : FieldIcons.cloudOff,
            detail: state.phoneDetail, spoken: "\(title). \(state.phoneDetail)"))
        if state.running {
            HStack(spacing: Spacing.s12) {
                ProgressView()
                Text("collection_download_continues_ios").font(FieldFont.caption).foregroundStyle(Contour.muted)
            }
        }
        Button(action: actions.download) {
            Label { Text(state.downloaded ? "collection_update" : "collection_download") } icon: { FieldIcon(FieldIcons.cloudDownload, size: 20) }
        }
        .buttonStyle(SecondaryButtonStyle())
        .disabled(state.running || !state.online)
        .accessibilityIdentifier("collection.download")
        if !state.online && !state.running {
            Text("collection_open_online_needs_connection").font(FieldFont.caption).foregroundStyle(Contour.muted)
        }
    }
}

/// The description, a few lines of it, with a way to read the rest.
private struct CollectionDescription: View {
    let text: String
    @State private var open = false

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Text(verbatim: text).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                .lineLimit(open ? nil : 3)
                .fixedSize(horizontal: false, vertical: true)
            if text.count > 140 {
                Button { open.toggle() } label: { Text(open ? "collection_description_less" : "collection_description_more").font(FieldFont.label) }
                    .foregroundStyle(Contour.accent)
                    .accessibilityIdentifier("collection.description.toggle")
            }
        }
    }
}

extension CollectionPageView where Extras == EmptyView {
    init(state: CollectionPageState, actions: CollectionPageActions) {
        self.init(state: state, actions: actions, extras: { EmptyView() })
    }
}
