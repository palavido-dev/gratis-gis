// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import GRDB

/// The device database: SQLite through GRDB, one file in Application Support.
/// Tables are the Android Room tables (see Records.swift). Later slices add
/// theirs as new migrations; a migration that has shipped is never edited.
final class FieldDatabase {
    private let queue: DatabaseQueue

    /// A file at `path`, or an in-memory database when `path` is nil (tests).
    init(path: String? = nil) throws {
        var config = Configuration()
        config.foreignKeysEnabled = false
        if let path {
            queue = try DatabaseQueue(path: path, configuration: config)
        } else {
            queue = try DatabaseQueue(configuration: config)
        }
        try Self.migrator.migrate(queue)
    }

    /// The app's database: `Application Support/GratisGIS/field.sqlite`, excluded from iCloud backup
    /// (it holds the work a person has not sent yet, and another person's phone must not receive it).
    static func openDefault() throws -> FieldDatabase {
        try FieldDatabase(path: supportDirectory().appendingPathComponent("field.sqlite").path)
    }

    /// `Application Support/GratisGIS`, excluded from iCloud backup along with everything inside it.
    static func supportDirectory() throws -> URL {
        let fm = FileManager.default
        var dir = try fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("GratisGIS", isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? dir.setResourceValues(values)
        return dir
    }

    static var migrator: DatabaseMigrator {
        var m = DatabaseMigrator()
        m.registerMigration("v1-collections-layers-features-forms") { db in
            try db.create(table: "collection") { t in
                t.column("id", .text).primaryKey()
                t.column("title", .text).notNull()
                t.column("mapId", .text).notNull()
                t.column("dataJson", .text).notNull()
                t.column("downloadedAt", .text)
                t.column("ownerUserId", .text)
                t.column("portal", .text)
            }
            try db.create(table: "layer") { t in
                t.column("collectionId", .text).notNull()
                t.column("dataLayerId", .text).notNull()
                t.column("layerKey", .text).notNull()
                t.column("label", .text).notNull()
                t.column("geometryType", .text)
                t.column("fieldsJson", .text).notNull()
                t.column("schemaHash", .text).notNull()
                t.column("editingPolicy", .text).notNull()
                t.column("addable", .boolean).notNull()
                t.column("boundFormItemId", .text)
                t.column("syncVersion", .integer)
                t.column("syncBboxJson", .text)
                t.column("attachmentsEnabled", .boolean).notNull().defaults(to: true)
                t.primaryKey(["collectionId", "dataLayerId", "layerKey"])
            }
            try db.create(index: "index_layer_collectionId", on: "layer", columns: ["collectionId"])
            try db.create(table: "feature") { t in
                t.column("collectionId", .text).notNull()
                t.column("dataLayerId", .text).notNull()
                t.column("layerKey", .text).notNull()
                t.column("globalId", .text).notNull()
                t.column("featureJson", .text).notNull()
                t.column("cachedAt", .text).notNull()
                t.primaryKey(["collectionId", "dataLayerId", "layerKey", "globalId"])
            }
            try db.create(index: "index_feature_layer", on: "feature", columns: ["collectionId", "dataLayerId", "layerKey"])
            try db.create(table: "form") { t in
                t.column("id", .text).primaryKey()
                t.column("schemaJson", .text).notNull()
                t.column("requiredEngineVersion", .integer)
                t.column("cachedAt", .text).notNull()
            }
        }
        m.registerMigration("v2-offline-package") { db in
            try db.create(table: "offline_package") { t in
                t.column("collectionId", .text).notNull()
                t.column("areaId", .text).notNull()
                t.column("packageId", .text).notNull()
                t.column("areaName", .text).notNull()
                t.column("filePath", .text).notNull()
                t.column("sizeBytes", .integer).notNull()
                t.column("downloadedAt", .text).notNull()
                t.primaryKey(["collectionId", "areaId"])
            }
        }
        return m
    }

    // MARK: collections

    func allCollections() async throws -> [CollectionRecord] {
        try await queue.read { db in try CollectionRecord.order(Column("title")).fetchAll(db) }
    }

    func collection(id: String) async throws -> CollectionRecord? {
        try await queue.read { db in try CollectionRecord.fetchOne(db, key: id) }
    }

    func upsert(_ row: CollectionRecord) async throws {
        try await queue.write { db in try row.save(db) }
    }

    /// Removes a collection and everything cached under it.
    func deleteCollection(id: String) async throws {
        try await queue.write { db in
            _ = try FeatureRecord.filter(Column("collectionId") == id).deleteAll(db)
            _ = try LayerRecord.filter(Column("collectionId") == id).deleteAll(db)
            _ = try CollectionRecord.deleteOne(db, key: id)
        }
    }

    // MARK: layers and features

    func layerCount(collectionId: String) async throws -> Int {
        try await queue.read { db in try LayerRecord.filter(Column("collectionId") == collectionId).fetchCount(db) }
    }

    func featureCount(collectionId: String) async throws -> Int {
        try await queue.read { db in try FeatureRecord.filter(Column("collectionId") == collectionId).fetchCount(db) }
    }

    func upsert(_ row: LayerRecord) async throws { try await queue.write { db in try row.save(db) } }
    func upsert(_ row: FeatureRecord) async throws { try await queue.write { db in try row.save(db) } }
    func upsert(_ row: FormRecord) async throws { try await queue.write { db in try row.save(db) } }

    // MARK: the download's reads and writes

    func layers(collectionId: String) async throws -> [LayerRecord] {
        try await queue.read { db in try LayerRecord.filter(Column("collectionId") == collectionId).order(Column("label")).fetchAll(db) }
    }

    /// Replace a collection's layer rows in one step, so a failure never leaves it with none.
    func replaceLayers(collectionId: String, with layers: [LayerRecord]) async throws {
        try await queue.write { db in
            _ = try LayerRecord.filter(Column("collectionId") == collectionId).deleteAll(db)
            for layer in layers { try layer.insert(db) }
        }
    }

    func deleteLayers(collectionId: String) async throws {
        try await queue.write { db in _ = try LayerRecord.filter(Column("collectionId") == collectionId).deleteAll(db) }
    }

    func insertFeatures(_ rows: [FeatureRecord]) async throws {
        try await queue.write { db in for row in rows { try row.save(db) } }
    }

    func deleteFeatures(collectionId: String) async throws {
        try await queue.write { db in _ = try FeatureRecord.filter(Column("collectionId") == collectionId).deleteAll(db) }
    }

    func deleteFeatures(collectionId: String, dataLayerId: String, layerKey: String) async throws {
        try await queue.write { db in
            _ = try FeatureRecord.filter(Column("collectionId") == collectionId && Column("dataLayerId") == dataLayerId
                                         && Column("layerKey") == layerKey).deleteAll(db)
        }
    }

    /// After a full pull: remove the layer's rows older than this pull's stamp (the ones that no longer exist on the server).
    func deleteStaleFeatures(collectionId: String, dataLayerId: String, layerKey: String, stamp: String) async throws {
        try await queue.write { db in
            try db.execute(sql: """
                DELETE FROM feature WHERE collectionId = ? AND dataLayerId = ? AND layerKey = ?
                AND cachedAt != ? AND julianday(cachedAt) < julianday(?)
                """, arguments: [collectionId, dataLayerId, layerKey, stamp, stamp])
        }
    }

    /// The layers that have cached rows, for pruning layers the map no longer has.
    func cachedLayers(collectionId: String) async throws -> [LayerRef] {
        try await queue.read { db in
            try Row.fetchAll(db, sql: "SELECT DISTINCT dataLayerId, layerKey FROM feature WHERE collectionId = ?", arguments: [collectionId])
                .map { LayerRef(dataLayerId: $0["dataLayerId"], layerKey: $0["layerKey"]) }
        }
    }

    func form(id: String) async throws -> FormRecord? {
        try await queue.read { db in try FormRecord.fetchOne(db, key: id) }
    }

    func features(collectionId: String, dataLayerId: String, layerKey: String) async throws -> [FeatureRecord] {
        try await queue.read { db in
            try FeatureRecord.filter(Column("collectionId") == collectionId && Column("dataLayerId") == dataLayerId
                                     && Column("layerKey") == layerKey).order(Column("globalId")).fetchAll(db)
        }
    }

    func upsert(_ row: OfflinePackageRecord) async throws { try await queue.write { db in try row.save(db) } }

    /// Forget one area's package row. The caller removes the file.
    func deletePackage(collectionId: String, areaId: String) async throws {
        try await queue.write { db in
            _ = try OfflinePackageRecord.filter(Column("collectionId") == collectionId && Column("areaId") == areaId).deleteAll(db)
        }
    }

    /// Bytes held per collection, for the storage screen. Text columns are measured as bytes (cast to a blob
    /// first, since SQLite's LENGTH counts characters on text), so the sums are close to what the database
    /// file holds without being exact: the file also carries indexes and free pages.
    func packageBytes() async throws -> [CollectionBytes] {
        try await collectionBytes("SELECT collectionId, SUM(sizeBytes) AS bytes FROM offline_package GROUP BY collectionId")
    }

    func featureBytes() async throws -> [CollectionBytes] {
        try await collectionBytes("SELECT collectionId, SUM(LENGTH(CAST(featureJson AS BLOB))) AS bytes FROM feature GROUP BY collectionId")
    }

    /// The collection item and its layer schemas. (Forms are shared by id between collections, so they
    /// are not counted against any one.)
    func schemaBytes() async throws -> [CollectionBytes] {
        try await collectionBytes("""
            SELECT collectionId, SUM(bytes) AS bytes FROM (
                SELECT id AS collectionId, LENGTH(CAST(dataJson AS BLOB)) AS bytes FROM collection
                UNION ALL
                SELECT collectionId, LENGTH(CAST(fieldsJson AS BLOB)) AS bytes FROM layer
            ) GROUP BY collectionId
            """)
    }

    private func collectionBytes(_ sql: String) async throws -> [CollectionBytes] {
        try await queue.read { db in
            try Row.fetchAll(db, sql: sql).map { row in
                CollectionBytes(collectionId: row["collectionId"], bytes: row["bytes"] ?? 0)
            }
        }
    }

    func packages(collectionId: String) async throws -> [OfflinePackageRecord] {
        try await queue.read { db in try OfflinePackageRecord.filter(Column("collectionId") == collectionId).fetchAll(db) }
    }

    /// Apply one delta page: upserts and deletes in a single transaction.
    func applyDelta(upserts: [FeatureRecord], deletes: [String], collectionId: String, dataLayerId: String, layerKey: String) async throws {
        try await queue.write { db in
            for row in upserts { try row.save(db) }
            for chunk in stride(from: 0, to: deletes.count, by: 900).map({ Array(deletes[$0..<min($0 + 900, deletes.count)]) }) {
                _ = try FeatureRecord.filter(Column("collectionId") == collectionId && Column("dataLayerId") == dataLayerId
                                             && Column("layerKey") == layerKey && chunk.contains(Column("globalId"))).deleteAll(db)
            }
        }
    }

    func tableNames() async throws -> [String] {
        try await queue.read { db in
            try String.fetchAll(db, sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'grdb_%' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        }
    }
}
