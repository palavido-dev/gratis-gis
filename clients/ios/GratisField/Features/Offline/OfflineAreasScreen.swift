// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// One collection's offline areas: the prepared areas the portal lists, whether each is on this device and
/// current, and download, update or delete for each.
struct OfflineAreasScreen: View {
    @StateObject private var model: OfflineAreasViewModel
    @State private var toDelete: AreaRow?
    @State private var deleteImpact: DeleteImpact?
    @State private var toRename: AreaRow?
    @State private var newName = ""
    @EnvironmentObject private var router: AppRouter
    private let collectionId: String

    init(model: OfflineAreasViewModel, collectionId: String) {
        _model = StateObject(wrappedValue: model)
        self.collectionId = collectionId
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: Spacing.s12) {
                Button {
                    // One map per collection on the stack: an earlier one (this screen was opened from it) is replaced.
                    router.path.removeAll { if case .map(let id, _) = $0 { return id == collectionId } else { return false } }
                    router.push(.map(collectionId: collectionId, openDownload: true))
                } label: {
                    Label { Text("offline_download_area") } icon: { FieldIcon(FieldIcons.cloudDownload, size: 20) }
                        .frame(maxWidth: .infinity, minHeight: Spacing.touchTarget)
                }
                .buttonStyle(.borderedProminent)
                .disabled(!model.portalReachable)
                .accessibilityIdentifier("offlineareas.download_area")
                if !model.portalReachable {
                    Banner("offline_no_connection", tone: .warn, icon: FieldIcons.wifiOff)
                }
                if model.mapReused {
                    Banner("offline_map_reused", tone: .info, systemImage: "checkmark.circle")
                }
                if let failure = model.failure {
                    Banner(verbatim: String(format: String(localized: "offline_job_error"), failure),
                           tone: .danger, systemImage: "exclamationmark.triangle")
                }
                if model.loading {
                    HStack(spacing: Spacing.s12) {
                        ProgressView()
                        Text("offline_loading").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                    }
                } else if model.rows.isEmpty {
                    Text("offline_empty").font(FieldFont.body).foregroundStyle(Contour.muted)
                } else {
                    ForEach(model.rows) { row in card(row) }
                }
                if let free = Self.freeSpace() {
                    Text(String(format: String(localized: "offline_free_space"), StorageModel.formatBytes(free)))
                        .font(FieldFont.caption).foregroundStyle(Contour.muted)
                }
                Text("offline_footer").font(FieldFont.caption).foregroundStyle(Contour.muted)
            }
            .padding(Spacing.gutter)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .background(Contour.surface0)
        .fieldScreen(title: String(localized: "offline_areas_title"))
        .task { await model.load() }
        // While the portal is still preparing an area, ask again every 12 seconds so its percent moves.
        .task(id: model.rows.contains { $0.state == .preparing }) {
            guard model.rows.contains(where: { $0.state == .preparing }) else { return }
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 12_000_000_000)
                if Task.isCancelled { break }
                await model.load()
            }
        }
        .alert("offline_rename_title", isPresented: Binding(get: { toRename != nil }, set: { if !$0 { toRename = nil } })) {
            TextField("offline_rename_label", text: $newName).accessibilityIdentifier("offlineareas.rename.field")
            Button("offline_rename_save") {
                if let row = toRename { let name = newName; Task { await model.rename(row, to: name) } }
                toRename = nil
            }
            Button("offline_cancel", role: .cancel) { toRename = nil }
        }
        .task(id: toDelete?.areaId) {
            deleteImpact = nil
            if let row = toDelete { deleteImpact = await model.deleteImpact(row) }
        }
        .confirmationDialog("offline_delete_title", isPresented: Binding(get: { toDelete != nil }, set: { if !$0 { toDelete = nil } }),
                            titleVisibility: .visible) {
            Button("offline_delete", role: .destructive) {
                if let row = toDelete { Task { await model.delete(row) } }
                toDelete = nil
            }
            Button("offline_cancel", role: .cancel) { toDelete = nil }
        } message: {
            Text(deleteMessage)
        }
    }

    /// Says what deleting really frees: nothing when another collection still uses the same file.
    private var deleteMessage: String {
        let name = toDelete?.name ?? ""
        guard let i = deleteImpact else { return String(format: String(localized: "offline_delete_body"), name) }
        if !i.sharedWithTitles.isEmpty {
            return String(format: String(localized: "offline_delete_body_shared"), name, i.sharedWithTitles.joined(separator: ", "))
        }
        if i.freedBytes > 0 {
            return String(format: String(localized: "offline_delete_body_frees"), name, StorageModel.formatBytes(i.freedBytes))
        }
        return String(format: String(localized: "offline_delete_body"), name)
    }

    private func card(_ row: AreaRow) -> some View {
        let busy = model.busyAreaId == row.areaId
        return VStack(alignment: .leading, spacing: Spacing.s8) {
            HStack {
                Text(verbatim: row.name).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                Spacer()
                Text(Self.stateTitle(row.state)).font(FieldFont.caption).foregroundStyle(Contour.muted)
            }
            if let meta = Self.meta(row) {
                Text(verbatim: meta).font(FieldFont.caption).foregroundStyle(Contour.muted)
            }
            if let shared = model.sharedWith[row.areaId], !shared.isEmpty {
                Text(verbatim: String(format: String(localized: "offline_shared_with"), shared.joined(separator: ", ")))
                    .font(FieldFont.caption).foregroundStyle(Contour.muted).accessibilityIdentifier("offlineareas.shared.\(row.areaId)")
            }
            if row.state == .preparing, let pct = row.prepPercent {
                ProgressView(value: Double(pct), total: 100)
                Text(verbatim: String(format: String(localized: "offline_preparing_percent"), pct)).font(FieldFont.caption).foregroundStyle(Contour.muted)
            }
            if let why = row.failure, row.state == .failed {
                Text(verbatim: why).font(FieldFont.caption).foregroundStyle(Contour.danger)
            }
            if busy {
                HStack(spacing: Spacing.s12) {
                    ProgressView()
                    Text(model.percent.map { String(format: String(localized: "offline_downloading_percent"), row.name, $0) }
                         ?? String(format: String(localized: "offline_downloading"), row.name))
                        .font(FieldFont.secondary).foregroundStyle(Contour.ink)
                }
                Text("offline_continues").font(FieldFont.caption).foregroundStyle(Contour.muted)
            } else {
                HStack(spacing: Spacing.s12) {
                    if row.canDownload {
                        Button("offline_download") { Task { await model.download(row) } }.buttonStyle(.borderedProminent)
                    }
                    if row.canUpdate {
                        Button("offline_update") { Task { await model.download(row) } }.buttonStyle(.borderedProminent)
                    }
                    if row.canRename {
                        Button("offline_rename") { newName = row.name; toRename = row }
                            .buttonStyle(.bordered).disabled(!model.portalReachable)
                            .accessibilityIdentifier("offlineareas.rename.\(row.areaId)")
                    }
                    if row.canDelete {
                        Button("offline_delete", role: .destructive) { toDelete = row }.buttonStyle(.bordered)
                    }
                }
                .disabled(model.busyAreaId != nil)
            }
        }
        .padding(Spacing.s12)
        .background(Contour.surface1)
        .clipShape(RoundedRectangle(cornerRadius: Radius.lg))
    }

    static func stateTitle(_ state: AreaState) -> LocalizedStringKey {
        switch state {
        case .ready: return "offline_state_ready"
        case .updateAvailable: return "offline_state_update"
        case .notDownloaded: return "offline_state_not_downloaded"
        case .preparing: return "offline_state_preparing_short"
        case .failed: return "offline_state_failed_short"
        case .onDeviceOnly: return "offline_state_device_only"
        }
    }

    /// "12.3 MB, zoom 8 to 14, downloaded Dec 5, 2026".
    static func meta(_ row: AreaRow) -> String? {
        var parts: [String] = []
        if let size = row.sizeBytes { parts.append(StorageModel.formatBytes(size)) }
        if let lo = row.minZoom, let hi = row.maxZoom { parts.append(String(format: String(localized: "offline_meta_zoom"), lo, hi)) }
        if let when = row.downloadedAt {
            parts.append(String(format: String(localized: "offline_meta_downloaded"), displayStamp(when)))
        }
        return parts.isEmpty ? nil : parts.joined(separator: ", ")
    }

    /// The stored ISO stamp as a short date and time in the person's locale.
    static func displayStamp(_ stamp: String) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = f.date(from: stamp) ?? ISO8601DateFormatter().date(from: stamp)
        return date.map { $0.formatted(date: .abbreviated, time: .shortened) } ?? stamp
    }

    static func freeSpace() -> Int64? {
        let url = URL(fileURLWithPath: NSHomeDirectory())
        let values = try? url.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        return values?.volumeAvailableCapacityForImportantUsage
    }
}
