// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One collection's offline areas: what the portal lists, what is on the device, and the actions.
/// A download or a delete here changes only that area's package, never the collection's data.
@MainActor
final class OfflineAreasViewModel: ObservableObject {
    @Published private(set) var rows: [AreaRow] = []
    @Published private(set) var loading = true
    /// False when the portal could not be asked: the list shows only what is on the device.
    @Published private(set) var portalReachable = true
    @Published private(set) var busyAreaId: String?
    @Published private(set) var percent: Int?
    @Published private(set) var failure: String?
    /// The area just downloaded was already on the phone (shared with another collection), so nothing was fetched.
    @Published private(set) var mapReused = false
    /// Titles of the other collections of this account that use the same map file, by area id.
    @Published private(set) var sharedWith: [String: [String]] = [:]

    private let collectionId: String
    private let db: FieldDatabase
    private let supportDir: URL
    private let locks: CollectionLocks
    private let fetchAreas: () async throws -> OfflineAreasResponse
    /// Downloads one area, under the collection's lock and a background task. Wired by `AppModel`.
    private let downloadArea: (OfflineAreaWithPackage, @escaping (Int64, Int64?) -> Void) async throws -> Bool
    /// Renames one of the person's own areas on the portal. Wired by `AppModel`.
    private let renameArea: (String, String) async throws -> Void
    private var entries: [String: OfflineAreaWithPackage] = [:]

    init(collectionId: String, db: FieldDatabase, supportDir: URL, locks: CollectionLocks,
         fetchAreas: @escaping () async throws -> OfflineAreasResponse,
         downloadArea: @escaping (OfflineAreaWithPackage, @escaping (Int64, Int64?) -> Void) async throws -> Bool,
         renameArea: @escaping (String, String) async throws -> Void) {
        self.collectionId = collectionId
        self.db = db
        self.supportDir = supportDir
        self.locks = locks
        self.fetchAreas = fetchAreas
        self.downloadArea = downloadArea
        self.renameArea = renameArea
    }

    func load() async {
        let stored: [OfflinePackageRecord] = (try? await db.packages(collectionId: collectionId)) ?? []
        var server: [OfflineAreaWithPackage]?
        do {
            let response = try await fetchAreas()
            server = response.areas
            entries = Dictionary(response.areas.map { ($0.area.id, $0) }, uniquingKeysWith: { a, _ in a })
        } catch {
            server = nil
            entries = [:]
        }
        portalReachable = server != nil
        let dir = supportDir
        rows = OfflineAreasModel.rows(server: server, stored: stored) { FileManager.default.fileExists(atPath: $0.fileURL(in: dir).path) }
        var shared: [String: [String]] = [:]
        for pkg in stored {
            let titles = await sharedTitles(of: pkg)
            if !titles.isEmpty { shared[pkg.areaId] = titles }
        }
        sharedWith = shared
        loading = false
    }

    /// Titles of the other collections of this account that use the same map file as `pkg`.
    private func sharedTitles(of pkg: OfflinePackageRecord) async -> [String] {
        let users = (try? await SharedPackages.otherUsers(db: db, of: pkg)) ?? []
        let mine = try? await db.collection(id: collectionId)
        var titles: [String] = []
        for id in Set(users.map(\.collectionId).filter { $0 != collectionId }).sorted() {
            // Only this account's own collections are named.
            if let c = try? await db.collection(id: id), c.ownerUserId == mine?.ownerUserId, c.portal == mine?.portal { titles.append(c.title) }
        }
        return titles
    }

    func download(_ row: AreaRow) async {
        guard busyAreaId == nil, let entry = entries[row.areaId] else { return }
        busyAreaId = row.areaId
        percent = nil
        failure = nil
        mapReused = false
        defer { busyAreaId = nil; percent = nil }
        do {
            mapReused = try await downloadArea(entry) { [weak self] received, total in
                Task { @MainActor [weak self] in
                    self?.percent = OfflineAreasModel.percent(received: received, total: total ?? entry.current?.sizeBytes)
                }
            }
        } catch is CancellationError {
        } catch {
            failure = AppModel.describe(error)
        }
        await load()
    }

    /// Rename on the portal first (the name lives there and follows the area), then on this device.
    func rename(_ row: AreaRow, to name: String) async {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard busyAreaId == nil, !trimmed.isEmpty else { return }
        failure = nil
        do {
            try await renameArea(row.areaId, String(trimmed.prefix(120)))
            try await db.renamePackages(collectionId: collectionId, areaId: row.areaId, name: String(trimmed.prefix(120)))
        } catch {
            failure = String(localized: "offline_rename_failed")
        }
        await load()
    }

    /// For the delete confirmation: nothing is freed when another collection still uses the file.
    func deleteImpact(_ row: AreaRow) async -> DeleteImpact {
        guard let stored = (try? await db.packages(collectionId: collectionId))?.first(where: { $0.areaId == row.areaId }) else {
            return DeleteImpact(freedBytes: 0, sharedWithTitles: [])
        }
        let users = (try? await SharedPackages.otherUsers(db: db, of: stored)) ?? []
        let titles = await sharedTitles(of: stored)
        if !titles.isEmpty { return DeleteImpact(freedBytes: 0, sharedWithTitles: titles) }
        // Frees nothing while any other row, even another area of this collection, still names the file.
        if !users.isEmpty { return DeleteImpact(freedBytes: 0, sharedWithTitles: []) }
        let size = ((try? FileManager.default.attributesOfItem(atPath: stored.fileURL(in: supportDir).path)[.size]) as? Int64) ?? 0
        return DeleteImpact(freedBytes: size, sharedWithTitles: [])
    }

    func delete(_ row: AreaRow) async {
        guard busyAreaId == nil else { return }
        busyAreaId = row.areaId
        failure = nil
        defer { busyAreaId = nil }
        do {
            // Under the collection's lock: a download of the same area must not be writing the file.
            let supportDir = self.supportDir, db = self.db, collectionId = self.collectionId, areaId = row.areaId
            try await locks.withLock(collectionId) {
                let stored = (try await db.packages(collectionId: collectionId)).first { $0.areaId == areaId }
                if let stored {
                    // Another collection may still use this file: the row goes, the file stays.
                    try await db.deletePackage(collectionId: collectionId, areaId: areaId)
                    try await SharedPackages.releaseIfUnused(db: db, supportDir: supportDir, filePath: stored.filePath)
                }
            }
        } catch {
            failure = AppModel.describe(error)
        }
        await load()
    }
}

/// What deleting one offline area would do: the bytes it frees, and the collections that still use the same file.
struct DeleteImpact: Equatable {
    var freedBytes: Int64
    var sharedWithTitles: [String]
}
