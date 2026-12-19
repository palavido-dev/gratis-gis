// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What a PMTiles file covers, read from its 127-byte header.
struct PackageCoverage: Equatable {
    /// `[west, south, east, north]` in degrees.
    var bbox: [Double]
    var minZoom: Int
    var maxZoom: Int
}

/// Offline basemap files shared between collections (mirrors Android `SharedPackages`). Two `offline_package`
/// rows may name one file; the file is deleted only when the last row lets go of it. Whether an existing file can
/// stand in for a request comes from the file's own header, the basemap id in the row key, and the download's age,
/// so no database change is needed. See plan/shared-offline-basemaps-design.md.
enum SharedPackages {
    /// A file older than this is replaced by a fresh download (Matt, Dec 19).
    static let maxAge: TimeInterval = 90 * 24 * 60 * 60
    private static let headerBytes = 127
    private static let eps = 1e-6

    /// The header of a v3 PMTiles file, or nil when it is missing, short or not PMTiles.
    static func readCoverage(_ url: URL) -> PackageCoverage? {
        guard let handle = try? FileHandle(forReadingFrom: url) else { return nil }
        defer { try? handle.close() }
        guard let data = try? handle.read(upToCount: headerBytes), data.count == headerBytes else { return nil }
        let b = [UInt8](data)
        guard Array(b[0..<7]) == Array("PMTiles".utf8), b[7] == 3 else { return nil }
        func e7(_ at: Int) -> Double {
            let raw = UInt32(b[at]) | UInt32(b[at + 1]) << 8 | UInt32(b[at + 2]) << 16 | UInt32(b[at + 3]) << 24
            return Double(Int32(bitPattern: raw)) / 1e7
        }
        return PackageCoverage(bbox: [e7(102), e7(106), e7(110), e7(114)], minZoom: Int(b[100]), maxZoom: Int(b[101]))
    }

    /// True when `have` contains a request for `bbox` at zooms `minZoom...maxZoom`.
    static func covers(_ have: PackageCoverage, bbox: [Double], minZoom: Int, maxZoom: Int) -> Bool {
        bbox.count == 4 && have.bbox.count == 4
            && have.bbox[0] <= bbox[0] + eps && have.bbox[1] <= bbox[1] + eps
            && have.bbox[2] >= bbox[2] - eps && have.bbox[3] >= bbox[3] - eps
            && have.minZoom <= minZoom && have.maxZoom >= maxZoom
    }

    /// Downloaded 90 days ago or less. An unreadable stamp is not fresh.
    static func isFresh(_ downloadedAt: String, now: Date = Date()) -> Bool {
        guard let at = parse(downloadedAt) else { return false }
        return at >= now.addingTimeInterval(-maxAge)
    }

    private static func parse(_ s: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = f.date(from: s) { return d }
        f.formatOptions = [.withInternetDateTime]
        return f.date(from: s)
    }

    /// Both streets (no `@@` part) or both the same imagery id.
    static func sameBasemap(_ a: String, _ b: String) -> Bool { basemap(a) == basemap(b) }

    private static func basemap(_ key: String) -> String? {
        guard let r = key.range(of: "@@") else { return nil }
        let id = String(key[r.upperBound...])
        return id.isEmpty ? nil : id
    }

    /// A stored row whose file can stand in for the request, or nil. Only rows of the same account and portal
    /// count, never the row being replaced, and the freshest match wins.
    static func findReusable(db: FieldDatabase, supportDir: URL, collectionId: String, areaId: String, bbox: [Double],
                             minZoom: Int, maxZoom: Int, now: Date = Date(),
                             coverage: (URL) -> PackageCoverage? = SharedPackages.readCoverage) async throws -> OfflinePackageRecord? {
        guard let mine = try await db.collection(id: collectionId), let owner = mine.ownerUserId, let portal = mine.portal else { return nil }
        var best: OfflinePackageRecord?
        for row in try await db.allPackages() {
            if row.collectionId == collectionId && row.areaId == areaId { continue }
            guard sameBasemap(row.areaId, areaId), isFresh(row.downloadedAt, now: now) else { continue }
            guard let c = try await db.collection(id: row.collectionId), c.ownerUserId == owner, c.portal == portal else { continue }
            guard let have = coverage(row.fileURL(in: supportDir)), covers(have, bbox: bbox, minZoom: minZoom, maxZoom: maxZoom) else { continue }
            if best == nil || row.downloadedAt > best!.downloadedAt { best = row }
        }
        return best
    }

    /// Other rows (any collection, any area) that name the same file as `row`.
    static func otherUsers(db: FieldDatabase, of row: OfflinePackageRecord) async throws -> [OfflinePackageRecord] {
        try await db.packages(filePath: row.filePath).filter { !($0.collectionId == row.collectionId && $0.areaId == row.areaId) }
    }

    /// Deletes the file (and its half-finished sibling) unless a row still names it. Returns the bytes freed.
    @discardableResult
    static func releaseIfUnused(db: FieldDatabase, supportDir: URL, filePath: String) async throws -> Int64 {
        if !(try await db.packages(filePath: filePath)).isEmpty { return 0 }
        let url = supportDir.appendingPathComponent(filePath)
        let freed = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int64) ?? 0
        try? FileManager.default.removeItem(at: url)
        try? FileManager.default.removeItem(at: url.appendingPathExtension("part"))
        return freed
    }

    /// After `fresh` arrived: any other row of the same account and basemap whose file lies wholly inside it now
    /// points at the new file, and files nobody names any more are deleted. Returns the bytes freed.
    @discardableResult
    static func mergeSmallerInto(db: FieldDatabase, supportDir: URL, fresh: OfflinePackageRecord, now: Date = Date(),
                                 coverage: (URL) -> PackageCoverage? = SharedPackages.readCoverage) async throws -> Int64 {
        guard let big = coverage(fresh.fileURL(in: supportDir)),
              let mine = try await db.collection(id: fresh.collectionId), let owner = mine.ownerUserId, let portal = mine.portal,
              isFresh(fresh.downloadedAt, now: now) else { return 0 }
        var freed: Int64 = 0
        for var row in try await db.allPackages() {
            if row.filePath == fresh.filePath || !sameBasemap(row.areaId, fresh.areaId) { continue }
            guard let c = try await db.collection(id: row.collectionId), c.ownerUserId == owner, c.portal == portal else { continue }
            guard let small = coverage(row.fileURL(in: supportDir)),
                  covers(big, bbox: small.bbox, minZoom: small.minZoom, maxZoom: small.maxZoom) else { continue }
            // Never move a row from a fresher file to an older one.
            if fresh.downloadedAt < row.downloadedAt { continue }
            let old = row.filePath
            row.filePath = fresh.filePath
            row.sizeBytes = fresh.sizeBytes
            row.downloadedAt = fresh.downloadedAt
            try await db.upsert(row)
            freed += try await releaseIfUnused(db: db, supportDir: supportDir, filePath: old)
        }
        return freed
    }
}
