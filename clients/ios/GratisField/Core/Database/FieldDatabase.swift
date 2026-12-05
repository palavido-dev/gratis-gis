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
        let fm = FileManager.default
        var dir = try fm.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
            .appendingPathComponent("GratisGIS", isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? dir.setResourceValues(values)
        return try FieldDatabase(path: dir.appendingPathComponent("field.sqlite").path)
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

    // MARK: layers and features (read and write arrive with the download slice; the counts are here for the list)

    func layerCount(collectionId: String) async throws -> Int {
        try await queue.read { db in try LayerRecord.filter(Column("collectionId") == collectionId).fetchCount(db) }
    }

    func featureCount(collectionId: String) async throws -> Int {
        try await queue.read { db in try FeatureRecord.filter(Column("collectionId") == collectionId).fetchCount(db) }
    }

    func upsert(_ row: LayerRecord) async throws { try await queue.write { db in try row.save(db) } }
    func upsert(_ row: FeatureRecord) async throws { try await queue.write { db in try row.save(db) } }
    func upsert(_ row: FormRecord) async throws { try await queue.write { db in try row.save(db) } }

    func tableNames() async throws -> [String] {
        try await queue.read { db in
            try String.fetchAll(db, sql: "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'grdb_%' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        }
    }
}
