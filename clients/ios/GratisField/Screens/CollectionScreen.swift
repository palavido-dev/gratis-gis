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
    /// A tapped draft whose collection is no longer on the phone: say why, and offer the download. The draft stays.
    @State private var draftIssue: DraftIssue?
    /// The draft picked in the drafts sheet, opened when the sheet is gone.
    @State private var draftToResume: String?
    /// Remove from device: the first question, then (only when unsent work would be lost) a sharper second one.
    @State private var removeAsk: RemovalPreview?
    @State private var removeFinal = false
    /// The collection's saved utility network, offered for removal too when no other collection on the phone uses it.
    @State private var removeNetwork: NetworkHost.SavedCopy?
    @State private var removeNetworkKept = false
    /// The network chosen in the first question, carried through the sharper second one.
    @State private var removeChosenNetwork: String?
    @State private var removeBusy = false
    @State private var removeError: String?

    var body: some View {
        let item = list.collection(id: collectionId)
        ScrollView {
            CollectionPageView(state: pageState(item), actions: pageActions(item)) {
                if let removeError { Banner(verbatim: removeError, tone: .danger, icon: FieldIcons.alertTriangle) }
                if let failure = download.failure {
                    Banner(verbatim: String(format: String(localized: "offline_job_error"), failure),
                           tone: .danger, icon: FieldIcons.alertTriangle)
                }
                // A big layer a pick question chooses from: left out unless the person says to keep it, and the choice can be undone here.
                if !download.running {
                    ForEach(download.pickChoices.skipped, id: \.layerKey) { s in
                        VStack(alignment: .leading, spacing: Spacing.s8) {
                            Text(verbatim: String(format: String(localized: "pick_big_note"), s.label, s.featureCount))
                                .font(FieldFont.secondary).foregroundStyle(Contour.muted)
                                .accessibilityIdentifier("collection.pickbig.note")
                            Button { Task { await download.keepBigSource(dataLayerId: s.dataLayerId, layerKey: s.layerKey) } } label: {
                                Text(verbatim: String(format: String(localized: "pick_big_keep"), PickSources.approxMegabytes(s.featureCount)))
                                    .frame(maxWidth: .infinity, minHeight: 56)
                            }
                            .buttonStyle(.bordered)
                            .disabled(!connectivity.online)
                            .accessibilityIdentifier("collection.pickbig.keep")
                        }
                    }
                    ForEach(download.pickKept.filter { download.pickChoices.allowed.contains(PickSources.layerId($0.dataLayerId, $0.layerKey)) }, id: \.layerKey) { s in
                        VStack(alignment: .leading, spacing: Spacing.s8) {
                            Text(verbatim: String(format: String(localized: "pick_big_kept"), s.label, s.featureCount, PickSources.approxMegabytes(s.featureCount)))
                                .font(FieldFont.secondary).foregroundStyle(Contour.muted)
                            Button { Task { await download.stopKeepingBigSource(dataLayerId: s.dataLayerId, layerKey: s.layerKey) } } label: {
                                Text("pick_big_stop").frame(maxWidth: .infinity, minHeight: 56)
                            }
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("collection.pickbig.stop")
                        }
                    }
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
            if let net = removeNetwork, !removeFinal {
                // The network goes too unless the person says otherwise (Android has it as a box ticked by default), also when
                // unsent work follows with a second question.
                Button(String(format: String(localized: "collection_remove_with_network"), ByteCountFormatter.string(fromByteCount: net.bytes, countStyle: .file)),
                       role: .destructive) { confirmRemove(p, alsoNetwork: net.id) }
                Button("collection_remove_keep_network", role: .destructive) { confirmRemove(p, alsoNetwork: nil) }
            } else {
                Button(removeFinal ? "collection_remove_final_confirm" : (p.losesWork ? "collection_remove_next" : "collection_remove_confirm"),
                       role: .destructive) { confirmRemove(p, alsoNetwork: removeFinal ? removeChosenNetwork : nil) }
            }
            Button("collection_remove_keep", role: .cancel) { removeAsk = nil; removeFinal = false; removeChosenNetwork = nil }
        } message: { p in
            Text(verbatim: Self.removeMessage(p, final: removeFinal, networkKept: removeNetworkKept))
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
        .alert(Text(draftIssue == .layerGone ? "draft_layer_gone_title" : "draft_needs_download_title"),
               isPresented: Binding(get: { draftIssue != nil }, set: { if !$0 { draftIssue = nil } })) {
            // Offline there is nothing to offer but the reason, and a removed layer does not come back by downloading; the draft stays.
            if draftIssue == .needsDownload, connectivity.online { Button("draft_needs_download_action") { pageActions(list.collection(id: collectionId)).download() } }
            Button("dialog_cancel", role: .cancel) {}
        } message: {
            if draftIssue == .layerGone { Text("draft_layer_gone_body") }
            else if connectivity.online { Text("draft_needs_download_body") } else { Text("draft_needs_download_offline") }
        }
        .sheet(isPresented: $showDrafts, onDismiss: {
            Task { await loadStart() }
            if let id = draftToResume, let support {
                draftToResume = nil
                Task {
                    do { form = try await support.resumeDraft(id) }
                    catch is DraftNeedsDownload { draftIssue = .needsDownload }
                    catch is DraftLayerGone { draftIssue = .layerGone }
                    catch { startError = AppModel.describe(error) }
                }
            }
        }) {
            if let support {
                DraftsSheet(drafts: drafts,
                            open: { draft in
                                // Opened once the sheet has finished leaving: an alert asked for while it animates away can be dropped.
                                draftToResume = draft.id
                                showDrafts = false
                            },
                            discard: { id in Task { await support.discardDraft(id); await loadStart() } })
                    .presentationDetents([.medium, .large])
            }
        }
    }

    // MARK: Page

    private func pageState(_ item: CollectionSummary?) -> CollectionPageState {
        var st = CollectionPageState()
        st.title = item?.title ?? ""
        st.description = item?.description
        st.online = connectivity.online
        st.formFirst = item?.entry == .form
        st.hasMap = item?.hasMap ?? true
        st.downloaded = isDownloaded
        st.running = download.running
        st.preparing = preparing
        st.hasLayers = info.hasLayers
        st.canAdd = info.canAdd
        st.targetLabels = info.targets.map(\.label)
        st.toSend = info.waiting.count
        st.needYou = info.waiting.filter { $0.status == .failed || $0.status == .needsYou }.count
        st.drafts = drafts.count
        st.refusedPhotos = info.refusedPhotos
        st.tapMode = (item?.downloaded ?? false) && (item?.tapButtonCount ?? 0) > 0
        st.phoneDetail = download.running ? progressText : isDownloaded ? summary : String(localized: "collection_not_downloaded")
        st.startError = startError
        st.removeBusy = removeBusy
        return st
    }

    private func pageActions(_ item: CollectionSummary?) -> CollectionPageActions {
        var a = CollectionPageActions()
        a.newRecord = { index in if info.targets.indices.contains(index) { openNew(info.targets[index]) } }
        a.startOnline = {
            Task {
                preparing = true
                let ok = await app.provision(collectionId: collectionId)
                if !ok { startError = String(localized: "collection_open_online_needs_connection") }
                preparing = false
                await loadStart()
                await list.refreshLocal()
            }
        }
        a.openMap = { router.push(.map(collectionId: collectionId)) }
        a.openOutbox = { router.push(.collectionOutbox(collectionId: collectionId)) }
        a.showDrafts = { showDrafts = true }
        a.openSubmissions = { router.push(.submissions(collectionId: collectionId)) }
        a.openOfflineAreas = { router.push(.offlineAreas(collectionId: collectionId)) }
        a.openTap = { router.push(.tap(collectionId: collectionId)) }
        a.download = {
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
        }
        a.remove = { askRemove() }
        return a
    }

    private var removeShown: Binding<Bool> {
        Binding(get: { removeAsk != nil }, set: { if !$0 { removeAsk = nil; removeFinal = false } })
    }

    private func askRemove() {
        removeError = nil
        Task {
            let answer = await app.removalNetwork(collectionId: collectionId)
            removeNetwork = answer.offer
            removeNetworkKept = answer.keptForOthers
            removeChosenNetwork = nil
            removeAsk = await app.removalPreview(collectionId: collectionId)
        }
    }

    /// The first Continue moves on to the sharper question when work would be lost; otherwise (or on the second) it removes.
    private func confirmRemove(_ preview: RemovalPreview, alsoNetwork: String? = nil) {
        if preview.losesWork && !removeFinal {
            // The alert closes itself when a button is pressed: show the second question on the next turn.
            removeChosenNetwork = alsoNetwork
            Task { @MainActor in
                removeAsk = preview
                removeFinal = true
            }
            return
        }
        removeFinal = false
        removeChosenNetwork = nil
        removeBusy = true
        Task {
            do {
                switch try await app.removeCollection(collectionId: collectionId, alsoNetwork: alsoNetwork, confirmed: preview) {
                case .sending: removeError = String(localized: "collection_remove_sending")
                case .moreToLose:
                    // Work was saved while the removal waited for a running download: it was not in what the person agreed to lose.
                    removeFinal = false
                    removeAsk = await app.removalPreview(collectionId: collectionId)
                case .removed: break
                }
            } catch { removeError = AppModel.describe(error) }
            removeBusy = false
            await download.loadLocal()
            await list.refreshLocal()
            if list.collection(id: collectionId)?.entry == .form { await loadStart() }
        }
    }

    private static func removeMessage(_ p: RemovalPreview, final: Bool, networkKept: Bool = false) -> String {
        RemovalCopy.message(p, final: final, networkKept: networkKept)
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
        return String(format: String(localized: "collection_downloaded"), Self.display(when), local.layers, local.features)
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
        return String(format: String(localized: "collection_downloading"), p.layers, p.features)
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
