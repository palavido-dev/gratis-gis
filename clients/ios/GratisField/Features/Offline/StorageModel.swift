// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What one collection holds on the device.
struct CollectionStorage: Equatable, Identifiable {
    var collectionId: String
    var title: String
    /// Prepared basemap packages, each file counted in full even when another collection shares it.
    var mapsBytes: Int64
    /// The part of `mapsBytes` in files another collection also uses.
    var sharedMapsBytes: Int64 = 0
    /// Cached features.
    var dataBytes: Int64
    /// The collection item, layer schemas and bound forms.
    var schemaBytes: Int64
    /// Edits and photos not yet sent (nothing yet: capture arrives with later slices).
    var unsentBytes: Int64

    var id: String { collectionId }
    var totalBytes: Int64 { mapsBytes + dataBytes + schemaBytes + unsentBytes }
}

/// Everything the device holds for this app, split the way the storage bar shows it.
struct StorageReport: Equatable {
    /// This account's collections, largest first.
    var collections: [CollectionStorage]
    /// What other accounts' copies on this device hold; sizes only, never names.
    var otherBytes: Int64
    /// Bytes the collections' rows count twice because they share a map file. Taken off the device total.
    var sharedOverlapBytes: Int64 = 0
    /// Map files that more than one collection uses, each counted once.
    var sharedMapsBytes: Int64 = 0
    /// The shared map files, largest first, for the Storage screen's list.
    var sharedMaps: [SharedMap] = []
    /// Files nothing names, or nil when they could not be counted.
    var leftover: LeftoverReport?

    /// Maps on the device, each shared file once.
    var mapsBytes: Int64 { collections.reduce(0) { $0 + $1.mapsBytes } - sharedOverlapBytes }
    var dataBytes: Int64 { collections.reduce(0) { $0 + $1.dataBytes } }
    var schemaBytes: Int64 { collections.reduce(0) { $0 + $1.schemaBytes } }
    var unsentBytes: Int64 { collections.reduce(0) { $0 + $1.unsentBytes } }
    var totalBytes: Int64 { mapsBytes + dataBytes + schemaBytes + unsentBytes + otherBytes }

    /// The bar: offline maps, then data (features, schema), then unsent work, then other accounts.
    /// Shares of the total, each 0 to 1.
    var barShares: [Double] {
        let total = totalBytes
        if total <= 0 { return [0, 0, 0, 0] }
        let t = Double(total)
        return [Double(mapsBytes) / t, Double(dataBytes + schemaBytes) / t, Double(unsentBytes) / t, Double(otherBytes) / t]
    }
}

/// Bytes for one collection, as a storage query reports them.
struct CollectionBytes: Equatable {
    var collectionId: String
    var bytes: Int64
}

/// One offline map file that more than one of this account's collections use.
struct SharedMap: Equatable, Identifiable {
    var path: String
    var bytes: Int64
    var collectionTitles: [String]
    /// Another account's row on this phone still names the file, so removing it frees nothing.
    var heldElsewhere = false
    var id: String { path }
}

/// One offline map file as a collection holds it. Two rows with the same `path` are one file on the phone.
struct PackageFile: Equatable {
    var collectionId: String
    var path: String
    var bytes: Int64
}

enum StorageModel {
    /// Put the database's per-collection sums together. `owned` is the signed-in account's cached collections;
    /// a row for any other collection id counts toward `otherBytes`, so the total is the device's without
    /// naming what another account has.
    static func build(owned: [CollectionRecord], packages: [CollectionBytes], features: [CollectionBytes],
                      schema: [CollectionBytes], queued: [CollectionBytes] = [], blobs: [CollectionBytes] = [],
                      packageFiles: [PackageFile] = []) -> StorageReport {
        func byId(_ rows: [CollectionBytes]) -> [String: Int64] {
            var out: [String: Int64] = [:]
            for r in rows { out[r.collectionId, default: 0] += r.bytes }
            return out
        }
        let ids = Set(owned.map { $0.id })
        // With the file list known, maps are summed from it so a file shared by two collections is seen as one.
        // Sharing is worked out over this account's collections only: another account's files never share with ours.
        let ownedFiles = packageFiles.filter { ids.contains($0.collectionId) }
        var foreignMapBytes: Int64 = 0
        var foreignSeen = Set<String>()
        for f in packageFiles where !ids.contains(f.collectionId) && foreignSeen.insert(f.path).inserted { foreignMapBytes += f.bytes }
        let foreignPaths = Set(packageFiles.filter { !ids.contains($0.collectionId) }.map { $0.path })
        var usersByPath: [String: Set<String>] = [:]
        for f in ownedFiles { usersByPath[f.path, default: []].insert(f.collectionId) }
        var maps = byId(packages)
        var sharedBy: [String: Int64] = [:]
        var overlap: Int64 = 0
        var sharedFiles: Int64 = 0
        if !packageFiles.isEmpty {
            maps = [:]
            var seen = Set<String>()
            for f in ownedFiles where seen.insert(f.collectionId + "\u{0}" + f.path).inserted {
                maps[f.collectionId, default: 0] += f.bytes
                if (usersByPath[f.path]?.count ?? 1) > 1 { sharedBy[f.collectionId, default: 0] += f.bytes }
            }
            var counted = Set<String>()
            for f in ownedFiles where counted.insert(f.path).inserted {
                let n = Int64(usersByPath[f.path]?.count ?? 1)
                overlap += f.bytes * (n - 1)
                if n > 1 { sharedFiles += f.bytes }
            }
        }
        let data = byId(features), sch = byId(schema), unsent = byId(queued + blobs)
        var rows: [CollectionStorage] = owned.map { c in
            CollectionStorage(collectionId: c.id, title: c.title, mapsBytes: maps[c.id] ?? 0, sharedMapsBytes: sharedBy[c.id] ?? 0, dataBytes: data[c.id] ?? 0,
                              schemaBytes: sch[c.id] ?? 0, unsentBytes: unsent[c.id] ?? 0)
        }
        rows.sort { a, b in
            a.totalBytes != b.totalBytes ? a.totalBytes > b.totalBytes : a.title.lowercased() < b.title.lowercased()
        }
        var other: Int64 = 0
        for m in [data, sch, unsent] {
            for (id, bytes) in m where !ids.contains(id) { other += bytes }
        }
        if packageFiles.isEmpty {
            for (id, bytes) in maps where !ids.contains(id) { other += bytes }
        } else {
            other += foreignMapBytes
        }
        let titles = Dictionary(owned.map { ($0.id, $0.title) }, uniquingKeysWith: { a, _ in a })
        var byPath: [String: [PackageFile]] = [:]
        for f in ownedFiles where (usersByPath[f.path]?.count ?? 1) > 1 { byPath[f.path, default: []].append(f) }
        let sharedList = byPath.map { path, files in
            SharedMap(path: path, bytes: files[0].bytes,
                      collectionTitles: Array(Set(files.map { titles[$0.collectionId] ?? $0.collectionId })).sorted(),
                      heldElsewhere: foreignPaths.contains(path))
        }.sorted { $0.bytes > $1.bytes }
        return StorageReport(collections: rows, otherBytes: other, sharedOverlapBytes: overlap, sharedMapsBytes: sharedFiles, sharedMaps: sharedList)
    }

    /// 1.5 MB, 312 KB, 12 B. Binary units, as Android's storage screen counts (iOS Settings counts decimal, so a figure can differ a little).
    static func formatBytes(_ bytes: Int64, locale: Locale = .current) -> String {
        let b = max(bytes, 0)
        let kb = 1024.0, mb = kb * 1024, gb = mb * 1024
        let d = Double(b)
        if b < 1024 { return "\(b) B" }
        if d < mb { return String(format: "%.0f KB", locale: locale, d / kb) }
        if d < gb { return String(format: "%.1f MB", locale: locale, d / mb) }
        return String(format: "%.2f GB", locale: locale, d / gb)
    }
}
