// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// One collection's page: what is on the device, and download or update. Offline areas,
/// drafts and the map arrive with later slices.
struct CollectionScreen: View {
    let collectionId: String
    var opensDrafts = false
    @EnvironmentObject private var list: CollectionsViewModel
    @EnvironmentObject private var model: AppModel

    var body: some View {
        CollectionContent(collectionId: collectionId, opensDrafts: opensDrafts, download: model.downloadModel(for: collectionId))
    }
}

private struct CollectionContent: View {
    let collectionId: String
    /// Opened from the drafts chip on its card: the drafts list comes up at once.
    let opensDrafts: Bool
    @ObservedObject var download: DownloadModel
    @EnvironmentObject private var list: CollectionsViewModel
    @EnvironmentObject private var router: AppRouter
    @EnvironmentObject private var app: AppModel
    @EnvironmentObject private var settings: AppSettings
    @StateObject private var connectivity = ConnectivityMonitor()
    /// A form-first collection's start screen: what the device holds for it.
    @State private var info = StartInfo()
    @State private var support: CaptureSupport?
    @State private var form: FormCaptureModel?
    @State private var drafts: [DraftSummary] = []
    @State private var showDrafts = false
    @State private var preparing = false
    @State private var startError: String?
    /// Remove from device: the first question, then (only when unsent work would be lost) a sharper second one.
    @State private var removeAsk: RemovalPreview?
    @State private var removeFinal = false
    @State private var removeBusy = false
    @State private var removeError: String?

    var body: some View {
        let item = list.collection(id: collectionId)
        let formFirst = item?.entry == .form
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.s12) {
                // The name, once, as wide as it needs: it wraps, it is never cut. The bar above has only Back.
                if let item {
                    Text(verbatim: item.title).font(FieldFont.headline).foregroundStyle(Contour.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, Spacing.s8)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("collection.title")
                }
                notices
                primaryAction(item: item, formFirst: formFirst)
                CollectionTileGrid(tiles: tiles(item: item, formFirst: formFirst))
                phoneSection(item: item)
                if let removeError { Banner(verbatim: removeError, tone: .danger, icon: FieldIcons.alertTriangle) }
                if let failure = download.failure {
                    Banner(verbatim: String(format: String(localized: "offline_job_error"), failure),
                           tone: .danger, icon: FieldIcons.alertTriangle)
                }
                if let shortfalls = download.progress?.shortfalls, !shortfalls.isEmpty {
                    VStack(alignment: .leading, spacing: Spacing.s4) {
                        Text("offline_shortfalls_title").font(FieldFont.label).foregroundStyle(Contour.ink)
                        ForEach(shortfalls, id: \.self) { line in
                            Text(verbatim: line).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                        }
                    }
                }
                if isDownloaded && !download.running {
                    // Quiet and apart, in the danger colour: it deletes the copy (and any work not yet sent), so it is
                    // not next to the buttons a wet thumb reaches for.
                    Button(role: .destructive) { askRemove() } label: {
                        Text("collection_remove").frame(maxWidth: .infinity, minHeight: 56)
                    }
                    .disabled(removeBusy)
                    .padding(.top, Spacing.s16)
                    .accessibilityIdentifier("collection.remove")
                }
            }
            .padding(Spacing.gutter)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Contour.surface0)
        .fieldScreen(title: "")
        .task { await download.loadLocal() }
        .task { await loadStart() }
        .task {
            guard opensDrafts else { return }
            await loadStart()
            if !drafts.isEmpty { showDrafts = true }
        }
        .onChange(of: download.running) { running in
            if !running { Task { await loadStart() } }
        }
        .alert(Text(removeFinal ? "collection_remove_final_title" : "collection_remove_title"), isPresented: removeShown, presenting: removeAsk) { p in
            Button(removeFinal ? "collection_remove_final_confirm" : (p.losesWork ? "collection_remove_next" : "collection_remove_confirm"),
                   role: .destructive) { confirmRemove(p) }
            Button("collection_remove_keep", role: .cancel) { removeAsk = nil; removeFinal = false }
        } message: { p in
            Text(verbatim: Self.removeMessage(p, final: removeFinal))
        }
        .fullScreenCover(item: $form) { f in
            if let support {
                FormCaptureScreen(model: f, title: f.setup.layer.label, location: support.location) {
                    let queued = f.submitted
                    form = nil
                    if queued { support.syncSoon() }
                    Task { await loadStart() }
                }
            }
        }
        .sheet(isPresented: $showDrafts, onDismiss: { Task { await loadStart() } }) {
            if let support {
                DraftsSheet(drafts: drafts,
                            open: { draft in
                                showDrafts = false
                                Task { form = try? await support.resumeDraft(draft.id) }
                            },
                            discard: { id in Task { await support.discardDraft(id); await loadStart() } })
                    .presentationDetents([.medium, .large])
            }
        }
    }

    // MARK: Page sections

    /// What the person must know before they act: offline, photos the portal refused, no right to add.
    @ViewBuilder
    private var notices: some View {
        if !connectivity.online {
            Banner("collection_notice_offline", tone: .warn, icon: FieldIcons.cloudOff)
                .accessibilityIdentifier("collection.notice.offline")
        }
        if info.refusedPhotos > 0 {
            Button { router.push(.collectionOutbox(collectionId: collectionId)) } label: {
                Banner(verbatim: String.localizedStringWithFormat(NSLocalizedString("collection_notice_refused", comment: ""), info.refusedPhotos),
                       tone: .danger, icon: FieldIcons.alertTriangle)
            }
            .buttonStyle(.plain)
            .accessibilityHint(Text("collection_notice_open_outbox"))
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("collection.notice.refused")
        }
        if info.hasLayers && !info.canAdd {
            Banner("collection_notice_no_add", tone: .info, icon: FieldIcons.alertTriangle)
                .accessibilityIdentifier("collection.notice.no_add")
        }
        if let startError { Banner(verbatim: startError, tone: .danger, icon: FieldIcons.alertTriangle) }
    }

    /// The one filled button on the page.
    @ViewBuilder
    private func primaryAction(item: CollectionSummary?, formFirst: Bool) -> some View {
        if formFirst {
            if !info.targets.isEmpty {
                ForEach(info.targets, id: \.targetId) { layer in
                    Button { openNew(layer) } label: {
                        Label { Group {
                            if info.targets.count == 1 { Text("collection_new_survey") }
                            else { Text(verbatim: String(format: String(localized: "collection_new_named"), layer.label)) }
                        } } icon: { FieldIcon(FieldIcons.plus, size: 20) }
                    }
                    .buttonStyle(PrimaryButtonStyle())
                    .accessibilityIdentifier("collection.new_record")
                }
            } else if !info.hasLayers {
                // Nothing on the device to fill in yet: fetch the forms (no records, no map) so the person can start now.
                Button {
                    Task {
                        preparing = true
                        let ok = await app.provision(collectionId: collectionId)
                        if !ok { startError = String(localized: "collection_open_online_needs_connection") }
                        preparing = false
                        await loadStart()
                        await list.refreshLocal()
                    }
                } label: { Text("collection_start_online") }
                .buttonStyle(PrimaryButtonStyle())
                .disabled(preparing || !connectivity.online)
                .accessibilityIdentifier("collection.start_online")
                if !connectivity.online { Text("collection_open_online_needs_connection").font(FieldFont.caption).foregroundStyle(Contour.muted) }
                if preparing { ProgressView() }
            }
        } else if item != nil {
            // A collection with a map opens on it: from the phone's copy, or live from the portal when there is none.
            Button { router.push(.map(collectionId: collectionId)) } label: {
                Label { Text(isDownloaded ? "collection_open_map" : "collection_open_online") } icon: { FieldIcon(FieldIcons.map, size: 20) }
            }
            .buttonStyle(PrimaryButtonStyle())
            .disabled(download.running || (!isDownloaded && !connectivity.online))
            .accessibilityIdentifier(isDownloaded ? "collection.open_map" : "collection.open_online")
            if !isDownloaded {
                if !connectivity.online { Text("collection_open_online_needs_connection").font(FieldFont.caption).foregroundStyle(Contour.muted) }
                Text("collection_open_map_needs_download").font(FieldFont.caption).foregroundStyle(Contour.muted)
            }
        }
    }

    /// The tiles: what is waiting, and where to go next. A tile that goes nowhere has no chevron.
    private func tiles(item: CollectionSummary?, formFirst: Bool) -> [CollectionTileSpec] {
        let toSend = info.waiting.count
        let needYou = info.waiting.filter { $0.status == .failed || $0.status == .needsYou }.count
        let toSendTitle = String(localized: "collection_tile_to_send")
        let draftsTitle = String(localized: "collection_drafts_title")
        let attention = String(localized: "collection_tile_attention")
        func said(_ title: String, _ value: Int) -> String { String(format: String(localized: "collection_tile_a11y"), title, String(value)) }
        var out: [CollectionTileSpec] = []
        out.append(CollectionTileSpec(
            id: "collection.tile.to_send", title: toSendTitle, icon: FieldIcons.cloudUpload, value: toSend,
            attention: needYou > 0 ? attention : nil,
            hint: toSend > 0 ? String(localized: "collection_hint_outbox") : nil,
            action: toSend > 0 ? { router.push(.collectionOutbox(collectionId: collectionId)) } : nil,
            spoken: [said(toSendTitle, toSend), needYou > 0 ? attention : nil].compactMap { $0 }.joined(separator: ". ")))
        out.append(CollectionTileSpec(
            id: "collection.drafts", title: draftsTitle, icon: FieldIcons.pencil, value: drafts.count,
            hint: drafts.isEmpty ? nil : String(localized: "collection_hint_drafts"),
            action: drafts.isEmpty ? nil : { showDrafts = true },
            spoken: said(draftsTitle, drafts.count)))
        let submissions = String(localized: "submissions_title")
        out.append(CollectionTileSpec(
            id: "collection.submissions", title: submissions, icon: FieldIcons.listChecks,
            hint: String(localized: "collection_hint_submissions"),
            action: { router.push(.submissions(collectionId: collectionId)) }, spoken: submissions))
        let hasMap = item?.hasMap ?? true
        if formFirst && hasMap {
            let title = String(localized: "collection_open_map")
            let reachable = isDownloaded || connectivity.online
            out.append(CollectionTileSpec(
                id: "collection.open_map", title: title, icon: FieldIcons.map,
                hint: reachable ? String(localized: "collection_hint_map") : nil,
                action: reachable ? { router.push(.map(collectionId: collectionId)) } : nil, spoken: title))
        }
        if hasMap {
            let title = String(localized: "offline_areas_title")
            out.append(CollectionTileSpec(
                id: "collection.offline_areas", title: title, icon: FieldIcons.cloudDownload,
                hint: String(localized: "collection_hint_offline_areas"),
                action: { router.push(.offlineAreas(collectionId: collectionId)) }, spoken: title))
        }
        if let item, item.downloaded, item.tapButtonCount > 0 {
            let title = String(localized: "tap_open")
            out.append(CollectionTileSpec(
                id: "collection.open_tap", title: title, icon: FieldIcons.crosshair,
                hint: String(localized: "collection_hint_tap"),
                action: { router.push(.tap(collectionId: collectionId)) }, spoken: title))
        }
        return out
    }

    /// What is on the phone: information, then the one button that changes it.
    @ViewBuilder
    private func phoneSection(item: CollectionSummary?) -> some View {
        let title = String(localized: download.running ? "collection_tile_downloading" : isDownloaded ? "collection_tile_on_phone" : "collection_tile_not_on_phone")
        let detail = download.running ? progressText
            : isDownloaded ? summary : String(localized: "collection_not_downloaded")
        CollectionTile(spec: CollectionTileSpec(
            id: "collection.status", title: title, icon: isDownloaded ? FieldIcons.check : FieldIcons.cloudOff,
            detail: detail, spoken: "\(title). \(detail)"))
        if download.running {
            HStack(spacing: Spacing.s12) {
                ProgressView()
                Text("offline_continues").font(FieldFont.caption).foregroundStyle(Contour.muted)
            }
        } else {
            Button {
                // A collection with a map is saved through the "Download this area" sheet: the records and the
                // basemaps chosen there come down together. The sheet needs the map, so it opens there.
                if !isDownloaded, (item?.hasMap ?? false), connectivity.online {
                    router.push(.map(collectionId: collectionId, openDownload: true))
                    return
                }
                Task {
                    await download.start()
                    await list.refreshLocal()
                }
            } label: {
                Label { Text(isDownloaded ? "offline_data_update" : "offline_data_download") } icon: { FieldIcon(FieldIcons.cloudDownload, size: 20) }
            }
            .buttonStyle(SecondaryButtonStyle())
            .accessibilityIdentifier("collection.download")
        }
    }

    private var removeShown: Binding<Bool> {
        Binding(get: { removeAsk != nil }, set: { if !$0 { removeAsk = nil; removeFinal = false } })
    }

    private func askRemove() {
        removeError = nil
        Task { removeAsk = await app.removalPreview(collectionId: collectionId) }
    }

    /// The first Continue moves on to the sharper question when work would be lost; otherwise (or on the second) it removes.
    private func confirmRemove(_ preview: RemovalPreview) {
        if preview.losesWork && !removeFinal {
            // The alert closes itself when a button is pressed: show the second question on the next turn.
            Task { @MainActor in
                removeAsk = preview
                removeFinal = true
            }
            return
        }
        removeFinal = false
        removeBusy = true
        Task {
            do {
                if try await app.removeCollection(collectionId: collectionId) == false {
                    removeError = String(localized: "collection_remove_sending")
                }
            } catch { removeError = AppModel.describe(error) }
            removeBusy = false
            await download.loadLocal()
            await list.refreshLocal()
            if list.collection(id: collectionId)?.entry == .form { await loadStart() }
        }
    }

    private static func removeMessage(_ p: RemovalPreview, final: Bool) -> String {
        if final { return String(format: String(localized: "collection_remove_final_body"), p.unsentEdits, p.drafts, p.photos) }
        var text = String(localized: "collection_remove_body")
        if p.bytes > 0 {
            text += "\n" + String(format: String(localized: "collection_remove_frees"), ByteCountFormatter.string(fromByteCount: p.bytes, countStyle: .file))
        }
        if p.losesWork {
            text += "\n" + String(format: String(localized: "collection_remove_unsent"), p.unsentEdits, p.drafts, p.photos)
        }
        return text
    }

    private static func statusText(_ status: OutboxStatus) -> String {
        switch status {
        case .waiting: return String(localized: "outbox_status_waiting")
        case .sending: return String(localized: "outbox_status_sending")
        case .failed, .needsYou: return String(localized: "outbox_status_failed")
        }
    }

    private func loadStart() async {
        if support == nil { support = app.makeCaptureSupport(settings: settings) }
        info = await app.startInfo(collectionId: collectionId)
        drafts = await support?.drafts(collectionId) ?? []
    }

    private func openNew(_ layer: LayerRecord) {
        guard let support else { return }
        startError = nil
        Task {
            do { form = try await support.makeTable(collectionId, layer.dataLayerId, layer.layerKey) }
            catch { startError = error.localizedDescription }
        }
    }

    /// Records are on the phone. A collection row can exist (a live one) with nothing downloaded yet.
    private var isDownloaded: Bool { download.local?.downloadedAt != nil }

    private var summary: String {
        guard let local = download.local, let when = local.downloadedAt else { return String(localized: "offline_data_none") }
        return String(format: String(localized: "offline_data_summary"), local.layers, local.features, Self.display(when))
    }

    private var progressText: String {
        let p = download.progress ?? DownloadProgress()
        if p.phase == .packages, !p.detail.isEmpty {
            if let total = p.packageTotal, total > 0 {
                let percent = Int(min(100, p.packageBytes * 100 / total))
                return String(format: String(localized: "offline_downloading_percent"), p.detail, percent)
            }
            return String(format: String(localized: "offline_downloading"), p.detail)
        }
        return String(format: String(localized: "offline_downloading_features"), p.layers, p.features)
    }

    /// The stored ISO stamp as a short date and time in the person's locale.
    static func display(_ stamp: String) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = f.date(from: stamp) ?? ISO8601DateFormatter().date(from: stamp)
        return date.map { $0.formatted(date: .abbreviated, time: .shortened) } ?? stamp
    }
}

private extension LayerRecord {
    /// A sublayer key is unique only inside its data layer.
    var targetId: String { "\(dataLayerId):\(layerKey)" }
}
