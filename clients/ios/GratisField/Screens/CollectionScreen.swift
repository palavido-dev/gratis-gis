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

    var body: some View {
        let item = list.collection(id: collectionId)
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.s16) {
                if let item {
                    Text(verbatim: item.title).font(FieldFont.headline).foregroundStyle(Contour.ink)
                }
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
                        Task {
                            await download.start()
                            await list.refreshLocal()
                        }
                    } label: {
                        Text(download.local == nil ? "offline_data_download" : "offline_data_update")
                    }
                    .buttonStyle(.borderedProminent)
                    if download.local != nil {
                        Text("offline_data_hint").font(FieldFont.caption).foregroundStyle(Contour.muted)
                    }
                }
                Button { router.push(.offlineAreas(collectionId: collectionId)) } label: {
                    Label { Text("offline_areas_title") } icon: { Image(systemName: "square.and.arrow.down") }
                }
                .buttonStyle(.bordered)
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
    }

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
