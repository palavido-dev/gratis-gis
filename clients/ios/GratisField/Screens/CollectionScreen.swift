// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// One collection's page: what is on the device, and download or update. Offline areas,
/// drafts and the map arrive with later slices.
struct CollectionScreen: View {
    let collectionId: String
    @EnvironmentObject private var list: CollectionsViewModel
    @EnvironmentObject private var model: AppModel

    var body: some View {
        CollectionContent(collectionId: collectionId, download: model.downloadModel(for: collectionId))
    }
}

private struct CollectionContent: View {
    let collectionId: String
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

    var body: some View {
        let item = list.collection(id: collectionId)
        let formFirst = item?.entry == .form
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.s16) {
                if let item {
                    Text(verbatim: item.title).font(FieldFont.headline).foregroundStyle(Contour.ink)
                }
                if formFirst { startSection(hasMap: item?.hasMap ?? false) }
                Text("offline_data_title").font(FieldFont.title).foregroundStyle(Contour.ink)
                Text(summary).font(FieldFont.body).foregroundStyle(Contour.muted)
                if download.running {
                    HStack(spacing: Spacing.s12) {
                        ProgressView()
                        Text(progressText).font(FieldFont.secondary).foregroundStyle(Contour.ink)
                    }
                    Text("offline_continues").font(FieldFont.caption).foregroundStyle(Contour.muted)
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
                        Text(isDownloaded ? "offline_data_update" : "offline_data_download")
                    }
                    .buttonStyle(.borderedProminent)
                    if !isDownloaded {
                        Text("offline_data_download_hint").font(FieldFont.caption).foregroundStyle(Contour.muted)
                    } else {
                        Text("offline_data_hint").font(FieldFont.caption).foregroundStyle(Contour.muted)
                    }
                }
                if item?.hasMap ?? true {
                    Button { router.push(.offlineAreas(collectionId: collectionId)) } label: {
                        Label { Text("offline_areas_title") } icon: { Image(systemName: "square.and.arrow.down") }
                    }
                    .buttonStyle(.bordered)
                }
                if let item, item.downloaded, item.tapButtonCount > 0 {
                    Button { router.push(.tap(collectionId: collectionId)) } label: {
                        Label { Text("tap_open") } icon: { Image(systemName: "hand.tap") }
                    }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("collection.open_tap")
                }
                Button { router.push(.submissions(collectionId: collectionId)) } label: {
                    Label { Text("submissions_title") } icon: { FieldIcon(FieldIcons.listChecks, size: 20) }
                }
                .buttonStyle(.bordered)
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
            }
            .padding(Spacing.gutter)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Contour.surface0)
        .fieldScreen(title: item?.title ?? String(localized: "screen_collections"))
        .task { await download.loadLocal() }
        .task(id: formFirst) { if formFirst { await loadStart() } }
        .onChange(of: download.running) { running in
            if !running && formFirst { Task { await loadStart() } }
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

    // MARK: Start screen (form-first collections)

    /// New survey, then the records waiting to send and the drafts. The map is one tap away when the collection has one.
    @ViewBuilder
    private func startSection(hasMap: Bool) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s12) {
            if !info.targets.isEmpty {
                ForEach(info.targets, id: \.targetId) { layer in
                    Button { openNew(layer) } label: {
                        Group {
                            if info.targets.count == 1 { Text("collection_new_survey") }
                            else { Text(verbatim: String(format: String(localized: "collection_new_named"), layer.label)) }
                        }
                        .frame(maxWidth: .infinity, minHeight: 56)
                    }
                    .buttonStyle(.borderedProminent)
                    .accessibilityIdentifier("collection.new_record")
                }
            } else {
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
                } label: {
                    Text("collection_start_online").frame(maxWidth: .infinity, minHeight: 56)
                }
                .buttonStyle(.borderedProminent)
                .disabled(preparing || !connectivity.online)
                .accessibilityIdentifier("collection.start_online")
                if !connectivity.online { Text("collection_open_online_needs_connection").font(FieldFont.caption).foregroundStyle(Contour.muted) }
                if preparing { ProgressView() }
            }
            if let startError { Banner(verbatim: startError, tone: .danger, icon: FieldIcons.alertTriangle) }
            if !drafts.isEmpty {
                Button { showDrafts = true } label: {
                    Text(verbatim: String(format: String(localized: "collections_drafts_open"), String(drafts.count))).frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .accessibilityIdentifier("collection.drafts")
            }
            if !info.waiting.isEmpty {
                Text("collection_waiting_title").font(FieldFont.title).foregroundStyle(Contour.ink)
                ForEach(info.waiting) { row in
                    Button { router.push(.outbox) } label: {
                        Text(verbatim: String(format: String(localized: "collection_queued_row"),
                                              row.layerLabel ?? String(localized: "collection_draft_unknown_layer"),
                                              Self.statusText(row.status), Self.display(row.queuedAt)))
                            .font(FieldFont.secondary).foregroundStyle(Contour.ink)
                            .frame(maxWidth: .infinity, alignment: .leading).padding(Spacing.s12)
                            .background(Contour.surface1, in: RoundedRectangle(cornerRadius: 8))
                    }
                    .buttonStyle(.plain)
                }
            }
            if hasMap {
                Button { router.push(.map(collectionId: collectionId)) } label: {
                    Text("collection_open_map").frame(maxWidth: .infinity)
                }
                .buttonStyle(.bordered)
                .disabled(!(list.collection(id: collectionId)?.downloaded ?? false) && !connectivity.online)
            }
        }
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
