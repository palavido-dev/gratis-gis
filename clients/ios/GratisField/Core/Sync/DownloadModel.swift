// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One collection's download, as the collection page shows it. Kept by `AppModel` per
/// collection, so leaving the page does not stop the run and coming back finds it.
@MainActor
final class DownloadModel: ObservableObject {
    struct Local: Equatable {
        var layers: Int
        var features: Int
        var downloadedAt: String?
    }

    /// Runs one download and returns its final progress. Wired by `AppModel`.
    typealias Run = (_ collectionId: String, _ onProgress: @escaping (DownloadProgress) -> Void) async throws -> DownloadProgress

    @Published private(set) var progress: DownloadProgress?
    @Published private(set) var running = false
    @Published private(set) var failure: String?
    @Published private(set) var local: Local?
    /// The layers its pick questions choose from that this phone keeps, and what it left out as too big (with the person's choice).
    @Published private(set) var pickKept: [PickSources.Source] = []
    @Published private(set) var pickChoices = PickSources.Choices()

    private let collectionId: String
    private let db: FieldDatabase
    private let scope: () async -> AccountScope?
    private let run: Run

    init(collectionId: String, db: FieldDatabase, scope: @escaping () async -> AccountScope?, run: @escaping Run) {
        self.collectionId = collectionId
        self.db = db
        self.scope = scope
        self.run = run
    }

    /// What this account has on the device for the collection (nil when nothing).
    func loadLocal() async {
        guard let scope = await scope(), let row = try? await db.collection(id: collectionId), scope.ownsCollection(row) else {
            local = nil
            return
        }
        let layers = (try? await db.layerCount(collectionId: collectionId)) ?? 0
        let features = (try? await db.ownFeatureCount(collectionId: collectionId)) ?? 0
        local = Local(layers: layers, features: features, downloadedAt: row.downloadedAt)
        pickKept = await PickSources.load(db: db, collectionId: collectionId)
        pickChoices = await PickSources.loadChoices(db: db, collectionId: collectionId)
    }

    /// The person chose to keep a big pick source on this phone anyway: remember it for this collection, then download.
    func keepBigSource(dataLayerId: String, layerKey: String) async {
        var c = await PickSources.loadChoices(db: db, collectionId: collectionId)
        let id = PickSources.layerId(dataLayerId, layerKey)
        if !c.allowed.contains(id) { c.allowed.append(id) }
        c.skipped.removeAll { $0.dataLayerId == dataLayerId && $0.layerKey == layerKey }
        try? await PickSources.saveChoices(db: db, collectionId: collectionId, choices: c, now: DownloadRules.stamp(Date()))
        await loadLocal()
        await start()
    }

    /// Undo that: the layer's rows leave the phone and the questions search it on the portal again.
    func stopKeepingBigSource(dataLayerId: String, layerKey: String) async {
        let now = DownloadRules.stamp(Date())
        var c = await PickSources.loadChoices(db: db, collectionId: collectionId)
        let sources = await PickSources.load(db: db, collectionId: collectionId)
        let gone = sources.first { $0.dataLayerId == dataLayerId && $0.layerKey == layerKey }
        try? await db.deleteFeatures(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey)
        try? await db.upsert(PickSources.record(collectionId: collectionId, sources: sources.filter { $0 != gone }, now: now))
        c.allowed.removeAll { $0 == PickSources.layerId(dataLayerId, layerKey) }
        let label = (gone?.label).flatMap { $0.isEmpty ? nil : $0 } ?? String(dataLayerId.prefix(8))
        c.skipped.append(PickSources.Skipped(dataLayerId: dataLayerId, layerKey: layerKey, label: label, featureCount: gone?.featureCount ?? 0))
        try? await PickSources.saveChoices(db: db, collectionId: collectionId, choices: c, now: now)
        await loadLocal()
    }

    /// Download or refresh. Returns when the run ends; a second call while one runs does nothing.
    func start() async {
        guard !running else { return }
        running = true
        failure = nil
        progress = DownloadProgress()
        defer { running = false }
        do {
            let final = try await run(collectionId) { [weak self] p in
                Task { @MainActor [weak self] in
                    guard let self, self.running else { return }
                    self.progress = p
                }
            }
            progress = final
        } catch is CancellationError {
            progress = nil
        } catch {
            failure = AppModel.describe(error)
            progress = nil
        }
        await loadLocal()
    }
}
