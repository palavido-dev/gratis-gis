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
