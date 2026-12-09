// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What one collection holds on the device.
struct CollectionStorage: Equatable, Identifiable {
    var collectionId: String
    var title: String
    /// Prepared basemap packages.
    var mapsBytes: Int64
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

    var mapsBytes: Int64 { collections.reduce(0) { $0 + $1.mapsBytes } }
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

enum StorageModel {
    /// Put the database's per-collection sums together. `owned` is the signed-in account's cached collections;
    /// a row for any other collection id counts toward `otherBytes`, so the total is the device's without
    /// naming what another account has.
    static func build(owned: [CollectionRecord], packages: [CollectionBytes], features: [CollectionBytes],
                      schema: [CollectionBytes]) -> StorageReport {
        func byId(_ rows: [CollectionBytes]) -> [String: Int64] {
            var out: [String: Int64] = [:]
            for r in rows { out[r.collectionId, default: 0] += r.bytes }
            return out
        }
        let maps = byId(packages), data = byId(features), sch = byId(schema)
        let ids = Set(owned.map { $0.id })
        var rows: [CollectionStorage] = owned.map { c in
            CollectionStorage(collectionId: c.id, title: c.title, mapsBytes: maps[c.id] ?? 0, dataBytes: data[c.id] ?? 0,
                              schemaBytes: sch[c.id] ?? 0, unsentBytes: 0)
        }
        rows.sort { a, b in
            a.totalBytes != b.totalBytes ? a.totalBytes > b.totalBytes : a.title.lowercased() < b.title.lowercased()
        }
        var other: Int64 = 0
        for m in [maps, data, sch] {
            for (id, bytes) in m where !ids.contains(id) { other += bytes }
        }
        return StorageReport(collections: rows, otherBytes: other)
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
