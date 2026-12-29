// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import GRDB

/// The device database: SQLite through GRDB, one file in Application Support.
/// Tables are the Android Room tables (see Records.swift). Later slices add
/// theirs as new migrations; a migration that has shipped is never edited.
final class FieldDatabase {
    let queue: DatabaseQueue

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

    /// A folder for the app's own files under `supportDirectory()`, so it stays out of iCloud and computer backups with
    /// the rest. Earlier builds kept some of these folders directly in Application Support, which is backed up: whatever
    /// is still there under the same name is moved in (nothing is deleted), so a phone that already has files keeps them.
    static func dataFolder(named name: String) -> URL {
        let fm = FileManager.default
        guard let support = try? supportDirectory() else {
            return (fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first ?? fm.temporaryDirectory)
                .appendingPathComponent(name, isDirectory: true)
        }
        let target = support.appendingPathComponent(name, isDirectory: true)
        if let old = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?.appendingPathComponent(name, isDirectory: true),
           fm.fileExists(atPath: old.path) {
            moveContents(of: old, into: target)
        }
        return target
    }

    /// Move `old` to `target`, or into it when it already exists. A file already at the target wins and the old one is
    /// dropped when it is the same; when it differs it moves in beside it under another name, so nothing is lost and
    /// nothing is left in the folder that is backed up.
    static func moveContents(of old: URL, into target: URL) {
        let fm = FileManager.default
        if !fm.fileExists(atPath: target.path) {
            if (try? fm.moveItem(at: old, to: target)) != nil { return }
        }
        try? fm.createDirectory(at: target, withIntermediateDirectories: true)
        for name in (try? fm.contentsOfDirectory(atPath: old.path)) ?? [] {
            let from = old.appendingPathComponent(name), to = target.appendingPathComponent(name)
            if !fm.fileExists(atPath: to.path) {
                try? fm.moveItem(at: from, to: to)
            } else if fm.contentsEqual(atPath: from.path, andPath: to.path) {
                try? fm.removeItem(at: from)
            } else {
                var n = 1
                var alt = target.appendingPathComponent("\(name).moved-\(n)")
                while fm.fileExists(atPath: alt.path) { n += 1; alt = target.appendingPathComponent("\(name).moved-\(n)") }
                try? fm.moveItem(at: from, to: alt)
            }
        }
        // Only an empty folder is removed here; anything that could not be moved stays where it was.
        if ((try? fm.contentsOfDirectory(atPath: old.path)) ?? []).isEmpty { try? fm.removeItem(at: old) }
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
        m.registerMigration("v3-queue-and-drafts") { db in
            // A queued edit. Mirrors Android's `queue` table and the web's `QueueRecord` field for field, because
            // the engine's `queue.*` functions take a row as JSON. `id` is the operation's id, not the feature's.
            try db.create(table: "queue") { t in
                t.column("id", .text).notNull()
                t.column("collectionId", .text).notNull()
                t.column("op", .text).notNull()
                t.column("dataLayerId", .text).notNull()
                t.column("layerKey", .text).notNull()
                t.column("globalId", .text).notNull()
                t.column("geometryJson", .text)
                t.column("propertiesJson", .text)
                t.column("queuedAt", .text).notNull()
                t.column("schemaHash", .text).notNull()
                t.column("syncStatus", .text).notNull()
                t.column("failureJson", .text)
                t.column("lastAttemptAt", .text)
                t.column("retryCount", .integer)
                t.column("ownerUserId", .text)
                t.column("baseObservationId", .text)
                t.column("conflictCurrentJson", .text)
                t.column("portal", .text)
                t.column("mayHaveReachedServer", .boolean).notNull().defaults(to: false)
                t.primaryKey(["collectionId", "id"])
            }
            try db.create(index: "index_queue_collectionId", on: "queue", columns: ["collectionId"])
            try db.create(index: "index_queue_collectionId_syncStatus", on: "queue", columns: ["collectionId", "syncStatus"])
            // An in-progress form response, kept on the device until it is submitted into the queue.
            try db.create(table: "draft") { t in
                t.column("id", .text).primaryKey()
                t.column("collectionId", .text).notNull()
                t.column("formId", .text).notNull()
                t.column("layerKey", .text)
                t.column("dataLayerId", .text)
                t.column("responseJson", .text).notNull()
                t.column("updatedAt", .text).notNull()
                t.column("ownerUserId", .text)
                t.column("portal", .text)
                t.column("geometryJson", .text)
                t.column("gpsFixJson", .text)
            }
            try db.create(index: "index_draft_collectionId", on: "draft", columns: ["collectionId"])
        }
        m.registerMigration("v4-blob") { db in
            // A file captured on the phone and not yet sent (Android `blob`). The bytes live in
            // Application Support/GratisGIS/blobs/<id>; the row never holds a path, because the app's
            // folder moves when the app is updated.
            try db.create(table: "blob") { t in
                t.column("id", .text).primaryKey()
                t.column("collectionId", .text).notNull()
                t.column("dataLayerId", .text).notNull()
                t.column("layerKey", .text).notNull()
                t.column("globalId", .text).notNull()
                t.column("fieldKey", .text)
                t.column("fileName", .text).notNull()
                t.column("mimeType", .text).notNull()
                t.column("sizeBytes", .integer).notNull()
                t.column("capturedAt", .text).notNull()
                t.column("ownerUserId", .text)
                t.column("portal", .text)
                t.column("state", .text).notNull()
                t.column("retryCount", .integer).notNull().defaults(to: 0)
                t.column("lastAttemptAt", .text)
                t.column("storageKey", .text)
                t.column("storageUrl", .text)
                t.column("failureJson", .text)
                t.column("storedAt", .text)
            }
            try db.create(index: "index_blob_feature", on: "blob", columns: ["collectionId", "dataLayerId", "layerKey", "globalId"])
        }
        m.registerMigration("v5-submission") { db in
            // What this phone saved, kept after it is sent, so "Saved today" and "My submissions" can list it
            // (Android `submission`). The queue forgets a row once it is sent; this does not, for 30 days.
            try db.create(table: "submission") { t in
                t.column("id", .text).primaryKey()
                t.column("collectionId", .text).notNull()
                t.column("dataLayerId", .text).notNull()
                t.column("layerKey", .text).notNull()
                t.column("globalId", .text).notNull()
                t.column("op", .text).notNull()
                t.column("at", .text).notNull()
                t.column("lat", .double)
                t.column("lon", .double)
                t.column("ownerUserId", .text)
                t.column("portal", .text)
            }
            try db.create(index: "index_submission_collection_at", on: "submission", columns: ["collectionId", "at"])
        }
        m.registerMigration("v6-attachment-delete") { db in
            // A layer attachment the person deleted, waiting to be deleted on the portal (Android `attachment_delete`).
            // The picture leaves the strip at once; this row is what the drain sends. One row per attachment id.
            try db.create(table: "attachment_delete") { t in
                t.column("id", .text).primaryKey()
                t.column("collectionId", .text).notNull()
                t.column("dataLayerId", .text).notNull()
                t.column("layerKey", .text).notNull()
                t.column("globalId", .text).notNull()
                t.column("fileName", .text).notNull()
                t.column("mimeType", .text).notNull()
                t.column("queuedAt", .text).notNull()
                t.column("ownerUserId", .text)
                t.column("portal", .text)
                t.column("state", .text).notNull()
                t.column("retryCount", .integer).notNull().defaults(to: 0)
                t.column("lastAttemptAt", .text)
                t.column("failureJson", .text)
            }
            try db.create(index: "index_attachment_delete_collection", on: "attachment_delete", columns: ["collectionId"])
        }
        m.registerMigration("v7-lowercase-global-ids") { db in
            try lowercaseGlobalIds(db)
        }
        m.registerMigration("v8-layer-clip-fingerprint") { db in
            // The clip fingerprint of a table under an area-limited share (Android `layer.syncClipFingerprint`).
            // Additive; existing rows read as nil, so their next refresh of such a table is one full pull.
            try db.alter(table: "layer") { t in
                t.add(column: "syncClipFingerprint", .text)
            }
        }
        m.registerMigration("v9-queue-label") { db in
            // What the Outbox calls a queued change ("Trash can"), worked out when it is queued from the whole record.
            // An update holds only the changed fields, and a record from the live map has no stored copy to name it by.
            // Additive; existing rows read as nil and keep the layer and id line.
            try db.alter(table: "queue") { t in
                t.add(column: "label", .text)
            }
        }
        m.registerMigration("v10-track-log") { db in
            // The track log (Android `track` and `track_point`): one walk per row, its points in the second table.
            try db.create(table: "track") { t in
                t.column("id", .text).primaryKey()
                t.column("name", .text).notNull()
                t.column("startedAt", .text).notNull()
                t.column("endedAt", .text)
                t.column("pointCount", .integer).notNull().defaults(to: 0)
                t.column("distanceM", .double).notNull().defaults(to: 0)
                t.column("ownerUserId", .text)
                t.column("portal", .text)
            }
            try db.create(index: "index_track_startedAt", on: "track", columns: ["startedAt"])
            try db.create(table: "track_point") { t in
                t.autoIncrementedPrimaryKey("id")
                t.column("trackId", .text).notNull()
                t.column("lat", .double).notNull()
                t.column("lon", .double).notNull()
                t.column("altitudeM", .double)
                t.column("accuracyM", .double)
                t.column("speedMps", .double)
                t.column("fixAtMs", .integer).notNull()
                t.column("source", .text).notNull()
            }
            try db.create(index: "index_track_point_trackId_fixAtMs", on: "track_point", columns: ["trackId", "fixAtMs"])
        }
        // A count of writes per layer, kept by triggers so it goes up for every write whoever makes it and never for a write
        // to another layer: the pick list's search index is current only while its layer's count has not moved. The first count
        // row is a guarded plain insert, never INSERT OR IGNORE: a row saved with INSERT OR REPLACE would make SQLite apply
        // REPLACE to the trigger's own insert and reset the count to 0.
        m.registerMigration("v11-feature-writes") { db in
            try db.execute(sql: "CREATE TABLE feature_writes (collectionId TEXT NOT NULL, dataLayerId TEXT NOT NULL, layerKey TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (collectionId, dataLayerId, layerKey))")
            for (event, rows) in [("INSERT", ["NEW"]), ("UPDATE", ["NEW", "OLD"]), ("DELETE", ["OLD"])] {
                let body = rows.map { r in
                    "INSERT INTO feature_writes (collectionId, dataLayerId, layerKey, n) SELECT \(r).collectionId, \(r).dataLayerId, \(r).layerKey, 0 WHERE NOT EXISTS (SELECT 1 FROM feature_writes WHERE collectionId = \(r).collectionId AND dataLayerId = \(r).dataLayerId AND layerKey = \(r).layerKey); UPDATE feature_writes SET n = n + 1 WHERE collectionId = \(r).collectionId AND dataLayerId = \(r).dataLayerId AND layerKey = \(r).layerKey;"
                }.joined(separator: " ")
                try db.execute(sql: "CREATE TRIGGER feature_writes_\(event.lowercased()) AFTER \(event) ON feature BEGIN \(body) END")
            }
        }
        return m
    }

    /// Versions up to 0.0.36 made a new record's id in capitals, but the portal keeps ids in lower case. Every row that
    /// names a record by id now uses the lower-case form, so a record queued under the old build and the copy the
    /// portal sends back are one record on the map, not two. A cached copy that already has a lower-case twin is dropped
    /// (the twin is the portal's own).
    static func lowercaseGlobalIds(_ db: Database) throws {
        // The capitalised ids in play, so a field that names one of them (a related record's parent) is changed with it
        // and no other text is touched.
        var ids = Set<String>()
        for table in ["feature", "queue", "blob", "attachment_delete", "submission"] {
            ids.formUnion(try String.fetchAll(db, sql: "SELECT DISTINCT globalId FROM \(table) WHERE globalId <> lower(globalId)"))
        }
        ids.formUnion(try String.fetchAll(db, sql: "SELECT id FROM draft WHERE id <> lower(id)"))
        guard !ids.isEmpty else { return }
        let lowerOf = Set(ids.map { $0.lowercased() })
        func lowered(_ value: JSONValue) -> JSONValue? {
            guard case .object(var o) = value else { return nil }
            var changed = false
            for (k, v) in o {
                if case .string(let text) = v, text != text.lowercased(), lowerOf.contains(text.lowercased()) {
                    o[k] = .string(text.lowercased())
                    changed = true
                }
            }
            return changed ? .object(o) : nil
        }

        // A cached copy carries its id inside the record too.
        for row in try Row.fetchAll(db, sql: "SELECT rowid, featureJson FROM feature WHERE globalId <> lower(globalId)") {
            guard case .object(var feature)? = JSONValue.parse(row["featureJson"] as String) else { continue }
            if case .string(let text)? = feature["id"], lowerOf.contains(text.lowercased()) { feature["id"] = .string(text.lowercased()) }
            if case .object(var props)? = feature["properties"] {
                if let fixed = lowered(.object(props)), case .object(let o) = fixed { props = o }
                feature["properties"] = .object(props)
            }
            try db.execute(sql: "UPDATE feature SET featureJson = ? WHERE rowid = ?",
                           arguments: [JSONValue.object(feature).jsonString, row["rowid"] as Int64])
        }
        // A queued related record names its parent by id, and a draft's answers may too.
        for row in try Row.fetchAll(db, sql: "SELECT rowid, propertiesJson FROM queue WHERE propertiesJson IS NOT NULL") {
            guard let text = row["propertiesJson"] as String?, let value = JSONValue.parse(text), let fixed = lowered(value) else { continue }
            try db.execute(sql: "UPDATE queue SET propertiesJson = ? WHERE rowid = ?", arguments: [fixed.jsonString, row["rowid"] as Int64])
        }
        for row in try Row.fetchAll(db, sql: "SELECT id, responseJson FROM draft") {
            guard let value = JSONValue.parse(row["responseJson"] as String), let fixed = lowered(value) else { continue }
            try db.execute(sql: "UPDATE draft SET responseJson = ? WHERE id = ?", arguments: [fixed.jsonString, row["id"] as String])
        }

        try db.execute(sql: """
            DELETE FROM feature WHERE globalId <> lower(globalId) AND EXISTS (
                SELECT 1 FROM feature twin WHERE twin.collectionId = feature.collectionId AND twin.dataLayerId = feature.dataLayerId
                    AND twin.layerKey = feature.layerKey AND twin.globalId = lower(feature.globalId))
            """)
        for table in ["feature", "queue", "blob", "attachment_delete", "submission"] {
            try db.execute(sql: "UPDATE \(table) SET globalId = lower(globalId) WHERE globalId <> lower(globalId)")
        }
        // A draft is named by its record's id, and the files kept for it are found by that id: both move together.
        try db.execute(sql: "DELETE FROM draft WHERE id <> lower(id) AND EXISTS (SELECT 1 FROM draft twin WHERE twin.id = lower(draft.id))")
        try db.execute(sql: "UPDATE draft SET id = lower(id) WHERE id <> lower(id)")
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
            let held = try LayerRecord.filter(Column("collectionId") == id).fetchAll(db)
            _ = try LayerRecord.filter(Column("collectionId") == id).deleteAll(db)
            // The pick lists kept for layer rules are per sublayer, shared by every collection that holds it: a sublayer's
            // go when the last one does.
            for layer in held {
                let others = try LayerRecord.filter(Column("dataLayerId") == layer.dataLayerId && Column("layerKey") == layer.layerKey).fetchCount(db)
                if others > 0 { continue }
                let prefix = RuleLists.layerPrefix(layer.dataLayerId, layer.layerKey)
                try db.execute(sql: "DELETE FROM form WHERE substr(id, 1, ?) = ?", arguments: [prefix.count, prefix])
            }
            try db.execute(sql: "DELETE FROM form WHERE substr(id, 1, ?) = ?", arguments: [AccessCheck.prefix(id).count, AccessCheck.prefix(id)])
            _ = try CollectionRecord.deleteOne(db, key: id)
        }
    }

    // MARK: layers and features

    func layerCount(collectionId: String) async throws -> Int {
        try await queue.read { db in try LayerRecord.filter(Column("collectionId") == collectionId).fetchCount(db) }
    }

    /// Every `form` row whose id starts with `prefix` (the pick list copies kept for layer rules).
    func forms(idPrefix prefix: String) async throws -> [FormRecord] {
        try await queue.read { db in
            try FormRecord.filter(sql: "substr(id, 1, ?) = ?", arguments: [prefix.count, prefix]).fetchAll(db)
        }
    }

    /// Write `rows` and delete the forms named by `deleting` in one transaction: all of it or none of it.
    func replaceForms(writing rows: [FormRecord], deleting ids: [String], keepingExisting: Bool = false) async throws {
        try await queue.write { db in
            for row in rows {
                if keepingExisting, try FormRecord.fetchOne(db, key: row.id) != nil { continue }
                try row.save(db)
            }
            for id in ids { _ = try FormRecord.deleteOne(db, key: id) }
        }
    }

    /// The move of pick lists from their old shared keys to each person's own (`PickListRefs.migrate`): every read of a
    /// pick list waits for it. nil when none is running (tests), which reads as done.
    var pickListsMigrated: Task<Bool, Never>?

    /// What became of a clip put into a record's stored state.
    enum ClipPlace: Equatable {
        case added
        /// The record has no draft and no kept edit (or the entry changed): the clip has no home.
        case nowhere
        /// The record may well exist but could not be judged (its draft or kept edit cannot be read): the file stays.
        case keep
    }

    /// Put a clip's id into the stored draft (a new record) or kept edit (an edit) of its record, in ONE write, so it cannot
    /// race another writer. A database error is thrown: the caller keeps the file then. Android `LateClips`.
    func addClipToStored(scope: AccountScope, collectionId: String, dataLayerId: String, layerKey: String, globalId: String,
                         path: String, entryKeys: [String: String] = [:], lineage: String? = nil,
                         blobId: String) async throws -> ClipPlace {
        try await queue.write { db in
            let now = QueueDrain.stamp(Date())
            if var draft = try DraftRecord.fetchOne(db, key: globalId), scope.ownsDraft(draft), draft.collectionId == collectionId,
               draft.dataLayerId == dataLayerId, draft.layerKey == layerKey {
                guard case .object(let answers)? = JSONValue.parse(draft.responseJson) else { return .keep }
                // The stored ids of the entries ride beside the answers; a draft kept before they were stored has none.
                let next: JSONObject
                switch LateClips.placeStored(answers, storedIds: EntryIds.read(answers), storedLineage: EntryIds.readLineage(answers), lineage: lineage,
                                             path: path, entryKeys: entryKeys, blobId: blobId) {
                case .gone: return .nowhere
                case .unproven: return .keep
                case .put(let placed): next = placed
                }
                draft.responseJson = JSONValue.object(next).jsonString
                draft.updatedAt = now
                try draft.save(db)
                return .added
            }
            let key = EditDraft.key(scope: scope, collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: globalId)
            if var row = try FormRecord.fetchOne(db, key: key) {
                // A kept edit that cannot be read is not proof the record is gone: the clip stays, the row is untouched.
                guard var kept = EditDraft.decode(row.schemaJson) else { return .keep }
                let next: JSONObject
                switch LateClips.placeStored(kept.answers, storedIds: kept.entryIds, storedLineage: kept.entryLineage, lineage: lineage,
                                             path: path, entryKeys: entryKeys, blobId: blobId) {
                case .gone: return .nowhere
                case .unproven: return .keep
                case .put(let placed): next = placed
                }
                kept.answers = next
                row.schemaJson = kept.json
                row.cachedAt = now
                try row.save(db)
                return .added
            }
            return .nowhere
        }
    }

    /// One collection's pick lists, read strictly (see `PickListRefs.strictIds`).
    func strictPickListIds(collectionId: String) async throws -> [String] {
        try await queue.read { db in try PickListRefs.strictIds(db, collectionId: collectionId) }
    }

    /// The sweep behind `PickListRefs.dropUnused`, all in ONE write: the reads of what the person holds and the deletes.
    func dropPickLists(scope: AccountScope, only: Set<String>?) async throws {
        try await queue.write { db in
            let start = PickListRefs.prefix(scope)
            let own = try FormRecord.filter(sql: "substr(id, 1, ?) = ?", arguments: [start.count, start]).fetchAll(db)
            if own.isEmpty { return }
            var holding = Set<String>()
            var draftForms = Set<String>()
            for c in try CollectionRecord.fetchAll(db) where scope.ownsCollection(c) { holding.insert(c.id) }
            // Unsent work and open drafts keep the lists of the collection they belong to, even when its row is gone.
            for d in try DraftRecord.fetchAll(db) where scope.ownsDraft(d) {
                holding.insert(d.collectionId)
                draftForms.insert(d.formId)
            }
            for q in try QueueRecord.filter(Column("ownerUserId") == scope.userId && Column("portal") == scope.portal).fetchAll(db) { holding.insert(q.collectionId) }
            var used = Set<String>()
            for collectionId in holding {
                // A collection that is gone has no layers to read. Its work cannot be opened until it is downloaded again,
                // and that fetches its lists.
                if try LayerRecord.filter(Column("collectionId") == collectionId).fetchCount(db) == 0 { continue }
                used.formUnion(try PickListRefs.strictIds(db, collectionId: collectionId))
            }
            // A draft's own form, for one started with no download (live map): its choices still come from these lists.
            for formId in draftForms {
                guard let row = try FormRecord.fetchOne(db, key: formId) else { continue }
                guard case .object(let schema)? = JSONValue.parse(row.schemaJson) else { throw PickListRefs.Unreadable() }
                used.formUnion(PickListRefs.fromQuestions(schema["questions"]))
            }
            for row in own {
                let id = String(row.id.dropFirst(start.count))
                if used.contains(id) { continue }
                if let only, !only.contains(id) { continue }
                _ = try FormRecord.deleteOne(db, key: row.id)
            }
        }
    }

    /// Every form record whose id starts with `prefix` (a collection's unfinished access checks).
    func deleteForms(withPrefix prefix: String) async throws {
        try await queue.write { db in
            try db.execute(sql: "DELETE FROM form WHERE substr(id, 1, ?) = ?", arguments: [prefix.count, prefix])
        }
    }

    func deleteForm(id: String) async throws {
        try await queue.write { db in _ = try FormRecord.deleteOne(db, key: id) }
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
    /// Swaps the collection's layers for the new set and saves the rows that go with them (related-table links, field
    /// access, layer rules) in the same transaction: either all of it is written or none, so an update that stops part
    /// way leaves the old set whole.
    func replaceLayers(collectionId: String, with layers: [LayerRecord], alongside rows: [FormRecord] = []) async throws {
        try await queue.write { db in
            _ = try LayerRecord.filter(Column("collectionId") == collectionId).deleteAll(db)
            for layer in layers { try layer.insert(db) }
            for row in rows { try row.save(db) }
        }
    }

    func deleteLayers(collectionId: String) async throws {
        try await queue.write { db in _ = try LayerRecord.filter(Column("collectionId") == collectionId).deleteAll(db) }
    }

    func deleteLayer(collectionId: String, dataLayerId: String, layerKey: String) async throws {
        try await queue.write { db in
            _ = try LayerRecord.filter(Column("collectionId") == collectionId && Column("dataLayerId") == dataLayerId
                                       && Column("layerKey") == layerKey).deleteAll(db)
        }
    }

    func insertFeatures(_ rows: [FeatureRecord]) async throws {
        try await queue.write { db in for row in rows { try row.save(db) } }
    }

    /// One cached feature, once it is gone on the portal.
    func deleteFeature(collectionId: String, dataLayerId: String, layerKey: String, globalId: String) async throws {
        try await queue.write { db in
            try db.execute(sql: "DELETE FROM feature WHERE collectionId = ? AND dataLayerId = ? AND layerKey = ? AND globalId = ?",
                           arguments: [collectionId, dataLayerId, layerKey, globalId])
        }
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

    /// How many writes this layer's rows have had (it only goes up). Android `FeatureWrites.of`.
    func featureWrites(collectionId: String, dataLayerId: String, layerKey: String) async -> Int64 {
        (try? await queue.read { db in
            try Int64.fetchOne(db, sql: "SELECT n FROM feature_writes WHERE collectionId = ? AND dataLayerId = ? AND layerKey = ?",
                               arguments: [collectionId, dataLayerId, layerKey])
        }).flatMap { $0 } ?? 0
    }

    /// Whether a layer holds any row (reads no JSON). Android `hasRows`.
    func featureHasRows(collectionId: String, dataLayerId: String, layerKey: String) async throws -> Bool {
        try await queue.read { db in
            try Bool.fetchOne(db, sql: "SELECT EXISTS(SELECT 1 FROM feature WHERE collectionId = ? AND dataLayerId = ? AND layerKey = ?)",
                              arguments: [collectionId, dataLayerId, layerKey]) ?? false
        }
    }

    /// The next `limit` rows of a layer after `after`, in id order, for reading a big layer a page at a time. Android `page`.
    func featurePage(collectionId: String, dataLayerId: String, layerKey: String, after: String, limit: Int) async throws -> [FeatureRecord] {
        try await queue.read { db in
            try FeatureRecord.fetchAll(db, sql: "SELECT * FROM feature WHERE collectionId = ? AND dataLayerId = ? AND layerKey = ? AND globalId > ? ORDER BY globalId LIMIT ?",
                                       arguments: [collectionId, dataLayerId, layerKey, after, limit])
        }
    }

    /// The cached features of one sublayer whose stored JSON mentions `needle` (a plain text match done in SQL, case
    /// insensitive for ASCII), plus the ones named in `globalIds`. Android `forLayerMentioning`.
    func features(collectionId: String, dataLayerId: String, layerKey: String, mentioning needle: String,
                  orGlobalIds globalIds: [String]) async throws -> [FeatureRecord] {
        var escaped = ""
        for ch in needle {
            if ch == "\\" || ch == "%" || ch == "_" { escaped.append("\\") }
            escaped.append(ch)
        }
        let pattern = "%" + escaped + "%"
        return try await queue.read { db in
            let base = FeatureRecord.filter(Column("collectionId") == collectionId && Column("dataLayerId") == dataLayerId
                                            && Column("layerKey") == layerKey)
            var rows = try base.filter(sql: "featureJson LIKE ? ESCAPE '\\'", arguments: [pattern]).fetchAll(db)
            if !globalIds.isEmpty {
                let have = Set(rows.map(\.globalId))
                let extra = try base.filter(globalIds.contains(Column("globalId"))).fetchAll(db)
                rows.append(contentsOf: extra.filter { !have.contains($0.globalId) })
            }
            return rows
        }
    }

    func upsert(_ row: OfflinePackageRecord) async throws { try await queue.write { db in try row.save(db) } }

    /// Forget one area's package row. The caller removes the file.
    func deletePackage(collectionId: String, areaId: String) async throws {
        try await queue.write { db in
            _ = try OfflinePackageRecord.filter(Column("collectionId") == collectionId && Column("areaId") == areaId).deleteAll(db)
        }
    }

    /// Rename the area on this device: its own package and any imagery package built for it (`areaId@@basemapId`,
    /// named "area · basemap"), so the list reads right while offline.
    func renamePackages(collectionId: String, areaId: String, name: String) async throws {
        try await queue.write { db in
            let rows = try OfflinePackageRecord.filter(Column("collectionId") == collectionId).fetchAll(db)
            for var row in rows {
                if row.areaId == areaId {
                    row.areaName = name
                } else if row.areaId.hasPrefix(areaId + "@@") {
                    let basemap = row.areaName.components(separatedBy: " · ").dropFirst().last ?? ""
                    row.areaName = basemap.isEmpty ? name : name + " · " + basemap
                } else {
                    continue
                }
                try row.update(db)
            }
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

    /// Every package row on the device, for sharing a file between collections.
    func allPackages() async throws -> [OfflinePackageRecord] {
        try await queue.read { db in try OfflinePackageRecord.fetchAll(db) }
    }

    /// Rows that name this file; more than one means collections share it.
    func packages(filePath: String) async throws -> [OfflinePackageRecord] {
        try await queue.read { db in try OfflinePackageRecord.filter(Column("filePath") == filePath).fetchAll(db) }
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

    // MARK: drafts and the queue

    func draft(id: String) async throws -> DraftRecord? {
        try await queue.read { db in try DraftRecord.fetchOne(db, key: id) }
    }

    func drafts(collectionId: String) async throws -> [DraftRecord] {
        try await queue.read { db in
            try DraftRecord.filter(Column("collectionId") == collectionId).order(Column("updatedAt").desc).fetchAll(db)
        }
    }

    /// Every draft on the phone, for counting by collection.
    func allDrafts() async throws -> [DraftRecord] {
        try await queue.read { db in try DraftRecord.fetchAll(db) }
    }

    /// Every draft on the phone now, and again after each change to them.
    func observeDrafts() -> AsyncStream<[DraftRecord]> {
        AsyncStream { continuation in
            let watch = ValueObservation.tracking { db in try DraftRecord.fetchAll(db) }
                .start(in: queue, onError: { _ in continuation.finish() }, onChange: { continuation.yield($0) })
            continuation.onTermination = { _ in watch.cancel() }
        }
    }

    /// How many unfinished edits of records are kept under [prefix] (see `EditDraft.prefix`).
    func editDraftCount(prefix: String) async -> Int {
        (try? await queue.read { db in
            try Int.fetchOne(db, sql: "SELECT COUNT(*) FROM form WHERE substr(id, 1, ?) = ?", arguments: [prefix.count, prefix])
        }) ?? 0
    }

    /// The same count, again after every change.
    func observeEditDraftCount(prefix: String) -> AsyncStream<Int> {
        AsyncStream { continuation in
            let watch = ValueObservation.tracking { db in
                try Int.fetchOne(db, sql: "SELECT COUNT(*) FROM form WHERE substr(id, 1, ?) = ?", arguments: [prefix.count, prefix]) ?? 0
            }
            .start(in: queue, onError: { _ in continuation.finish() }, onChange: { continuation.yield($0) })
            continuation.onTermination = { _ in watch.cancel() }
        }
    }

    /// Remove every kept edit under [prefix].
    func deleteEditDrafts(prefix: String) async throws {
        try await queue.write { db in
            try db.execute(sql: "DELETE FROM form WHERE substr(id, 1, ?) = ?", arguments: [prefix.count, prefix])
        }
    }

    func saveDraft(_ row: DraftRecord) async throws { try await queue.write { db in try row.save(db) } }

    func deleteDraft(id: String) async throws {
        try await queue.write { db in _ = try DraftRecord.deleteOne(db, key: id) }
    }

    func queuedRows(collectionId: String) async throws -> [QueueRecord] {
        try await queue.read { db in
            try QueueRecord.filter(Column("collectionId") == collectionId).order(Column("queuedAt")).fetchAll(db)
        }
    }

    /// Every queued row of this account on this portal, across collections, oldest first.
    func queuedRows(scope: AccountScope) async throws -> [QueueRecord] {
        try await queue.read { db in
            try QueueRecord.filter(Column("ownerUserId") == scope.userId && Column("portal") == scope.portal)
                .order(Column("queuedAt")).fetchAll(db)
        }
    }

    /// This account's queued rows now, and again after every write to the queue (a capture, an undo, a discard, a removal,
    /// a pass), so the unsent counts never wait for a send to end.
    func observeQueuedRows(scope: AccountScope) -> AsyncStream<[QueueRecord]> {
        AsyncStream { continuation in
            let observation = ValueObservation.tracking { db in
                try QueueRecord.filter(Column("ownerUserId") == scope.userId && Column("portal") == scope.portal)
                    .order(Column("queuedAt")).fetchAll(db)
            }
            let watch = observation.start(in: queue, onError: { _ in continuation.finish() }, onChange: { continuation.yield($0) })
            continuation.onTermination = { _ in watch.cancel() }
        }
    }

    /// The unsent total (see `UnsentCounts.unsentTotal`) right now.
    func unsentTotal(scope: AccountScope) async throws -> Int {
        try await queue.read { db in try UnsentCounts.unsentTotal(db, scope: scope) }
    }

    /// The unsent total (see `UnsentCounts.unsentTotal`) now, and again after every write to the queue or the files.
    func observeUnsentTotal(scope: AccountScope) -> AsyncStream<Int> {
        AsyncStream { continuation in
            let observation = ValueObservation.tracking { db in try UnsentCounts.unsentTotal(db, scope: scope) }
            let watch = observation.start(in: queue, onError: { _ in continuation.finish() }, onChange: { continuation.yield($0) })
            continuation.onTermination = { _ in watch.cancel() }
        }
    }

    func queuedCollectionIds() async throws -> [String] {
        try await queue.read { db in try String.fetchAll(db, sql: "SELECT DISTINCT collectionId FROM queue") }
    }

    /// Every collection with something to send: queued records, but also a queued attachment delete or a layer picture
    /// waiting to go, or a form's photos following their record, which exist with no queued record when the feature itself
    /// was already on the portal.
    func collectionIdsWithWork() async throws -> [String] {
        try await queue.read { db in
            try String.fetchAll(db, sql: """
                SELECT collectionId FROM queue
                UNION SELECT collectionId FROM attachment_delete WHERE state != 'rejected'
                UNION SELECT collectionId FROM blob WHERE state IN ('pending', 'uploading', 'failed', 'insert-sent')
                """)
        }
    }

    /// The collections with something this person can still send, for the access check at the start of a sync.
    func collectionsToCheck(scope: AccountScope) async throws -> [String] {
        try await queue.read { db in
            FieldAccessRefresh.collectionsWithWork(
                scope: scope,
                queue: try QueueRecord.fetchAll(db),
                blobs: try BlobRecord.fetchAll(db),
                deletes: try AttachmentDeleteRecord.fetchAll(db))
        }
    }

    /// A whole pass for a collection failed before or between rows: put the reason on this account's waiting rows (a row already failed keeps its own, more specific reason).
    func noteDrainFailure(collectionId: String, scope: AccountScope, reason: String) async throws {
        try await queue.write { db in
            try db.execute(sql: """
                UPDATE queue SET failureJson = ?
                WHERE collectionId = ? AND ownerUserId = ? AND portal = ? AND syncStatus = 'pending'
                """, arguments: [reason, collectionId, scope.userId, scope.portal])
        }
    }

    func saveQueueRow(_ row: QueueRecord) async throws { try await queue.write { db in try row.save(db) } }

    /// Take a row for sending only if it is still as it was read, so two drains cannot both send it. From the claim
    /// on the request may reach the server, so the row is marked and stays marked on every write back.
    func claimQueueRow(collectionId: String, id: String, expectedStatus: String, expectedAttemptAt: String?, attemptAt: String) async throws -> Bool {
        try await queue.write { db in
            try db.execute(sql: """
                UPDATE queue SET syncStatus = 'syncing', lastAttemptAt = ?, mayHaveReachedServer = 1
                WHERE collectionId = ? AND id = ? AND syncStatus = ? AND lastAttemptAt IS ?
                """, arguments: [attemptAt, collectionId, id, expectedStatus, expectedAttemptAt])
            return db.changesCount == 1
        }
    }

    func deleteQueueRow(collectionId: String, id: String) async throws {
        try await queue.write { db in try db.execute(sql: "DELETE FROM queue WHERE collectionId = ? AND id = ?", arguments: [collectionId, id]) }
    }

    /// Put a failed or refused row back in line, refusal and attempt history cleared. Leaves a row a drain claimed alone.
    func requeueRow(collectionId: String, id: String) async throws -> Bool {
        try await queue.write { db in
            try db.execute(sql: """
                UPDATE queue SET syncStatus = 'pending', failureJson = NULL, conflictCurrentJson = NULL, retryCount = NULL, lastAttemptAt = NULL
                WHERE collectionId = ? AND id = ? AND syncStatus IN ('failed', 'rejected')
                """, arguments: [collectionId, id])
            return db.changesCount == 1
        }
    }

    /// Throw away a refused row. Only one that is still refused goes: never one a drain is sending.
    /// Returns the row that went, so the caller can delete the files that were waiting to go with it.
    func discardRefusedRow(collectionId: String, id: String) async throws -> QueueRecord? {
        try await queue.write { db in
            let row = try QueueRecord.fetchOne(db, sql: "SELECT * FROM queue WHERE collectionId = ? AND id = ?", arguments: [collectionId, id])
            try db.execute(sql: "DELETE FROM queue WHERE collectionId = ? AND id = ? AND syncStatus = 'rejected'", arguments: [collectionId, id])
            return db.changesCount == 1 ? row : nil
        }
    }

    /// Throw out unsent rows together, but only when none of them is being sent right now: all go or none does.
    /// Returns whether they went.
    func discardUnsentRows(collectionId: String, ids: [String]) async throws -> Bool {
        guard !ids.isEmpty else { return true }
        return try await queue.write { db in
            let marks = ids.map { _ in "?" }.joined(separator: ",")
            let args = StatementArguments([collectionId] + ids)
            let sending = try Int.fetchOne(db, sql: "SELECT COUNT(*) FROM queue WHERE collectionId = ? AND id IN (\(marks)) AND syncStatus = 'syncing'", arguments: args) ?? 0
            if sending > 0 { return false }
            try db.execute(sql: "DELETE FROM queue WHERE collectionId = ? AND id IN (\(marks))", arguments: args)
            return true
        }
    }

    /// Which of one account's items in a collection would be lost by removing it: queued rows, photo deletes, drafts (with their
    /// saved time), kept edits and photos. Counts can stay equal while the items change, so a recount compares these.
    /// A second edit of a queued record is folded into its row (same id and queued time), so its content is part of its identity.
    private static func contentHash(_ parts: String?...) -> UInt64 {
        var h: UInt64 = 14695981039346656037
        for byte in parts.map({ $0 ?? "" }).joined(separator: "\u{1F}").utf8 { h = (h ^ UInt64(byte)) &* 1099511628211 }
        return h
    }

    static func unsentIds(_ db: Database, scope: AccountScope, collectionId: String, editDraftPrefix: String) throws -> Set<String> {
        func owns(_ owner: String?, _ portal: String?) -> Bool { owner == scope.userId && portal == scope.portal }
        var ids = Set<String>()
        for r in try QueueRecord.filter(Column("collectionId") == collectionId).fetchAll(db) where owns(r.ownerUserId, r.portal) { ids.insert("q:\(r.id):\(r.queuedAt):\(Self.contentHash(r.op, r.geometryJson, r.propertiesJson))") }
        for r in try AttachmentDeleteRecord.filter(Column("collectionId") == collectionId).fetchAll(db) where owns(r.ownerUserId, r.portal) { ids.insert("a:\(r.id)") }
        for r in try DraftRecord.filter(Column("collectionId") == collectionId).fetchAll(db) where scope.ownsDraft(r) { ids.insert("d:\(r.id):\(r.updatedAt)") }
        for r in try FormRecord.fetchAll(db, sql: "SELECT * FROM form WHERE substr(id, 1, ?) = ?", arguments: [editDraftPrefix.count, editDraftPrefix]) { ids.insert("e:\(r.id):\(r.cachedAt)") }
        for r in try BlobRecord.filter(Column("collectionId") == collectionId).fetchAll(db) where owns(r.ownerUserId, r.portal) { ids.insert("b:\(r.id)") }
        return ids
    }

    func unsentIds(scope: AccountScope, collectionId: String, editDraftPrefix: String) async throws -> Set<String> {
        try await queue.read { db in try Self.unsentIds(db, scope: scope, collectionId: collectionId, editDraftPrefix: editDraftPrefix) }
    }

    enum UnsentDiscard: Equatable {
        /// Everything of the account's own unsent work is gone; the ids are the photo files to delete now.
        case discarded(blobIds: [String])
        /// An item that was not in the confirmed list exists now: nothing was touched.
        case moreToLose
        /// A send claimed a row or a photo: nothing was touched.
        case sending
    }

    /// The recount and the delete of every unsent item of this account in the collection, in ONE write: a save lands either
    /// before it (and is counted) or after it (and is kept). A send that claimed a row or photo rolls it all back.
    func discardUnsentWork(scope: AccountScope, collectionId: String, confirmedIds: Set<String>?, editDraftPrefix: String) async throws -> UnsentDiscard {
        try await queue.write { db in
            if let confirmedIds {
                let now = try Self.unsentIds(db, scope: scope, collectionId: collectionId, editDraftPrefix: editDraftPrefix)
                if !now.isSubset(of: confirmedIds) { return .moreToLose }
            }
            func owns(_ owner: String?, _ portal: String?) -> Bool { owner == scope.userId && portal == scope.portal }
            let rows = try QueueRecord.filter(Column("collectionId") == collectionId).fetchAll(db).filter { owns($0.ownerUserId, $0.portal) }
            if rows.contains(where: { $0.syncStatus == "syncing" }) { return .sending }
            let files = try BlobRecord.filter(Column("collectionId") == collectionId).fetchAll(db).filter { owns($0.ownerUserId, $0.portal) }
            if files.contains(where: { $0.state == BlobStates.uploading }) { return .sending }
            let deletes = try AttachmentDeleteRecord.filter(Column("collectionId") == collectionId).fetchAll(db).filter { owns($0.ownerUserId, $0.portal) }
            if deletes.contains(where: { $0.state == BlobStates.uploading }) { return .sending }
            for r in rows {
                try db.execute(sql: "DELETE FROM queue WHERE id = ?", arguments: [r.id])
                // What never left the phone must not be listed as sent if the collection comes back today.
                try db.execute(sql: "DELETE FROM submission WHERE id = ?", arguments: [SubmissionRecord.idOf(r.collectionId, r.dataLayerId, r.layerKey, r.globalId)])
            }
            for f in files { try db.execute(sql: "DELETE FROM blob WHERE id = ?", arguments: [f.id]) }
            for d in try DraftRecord.filter(Column("collectionId") == collectionId).fetchAll(db) where scope.ownsDraft(d) { _ = try DraftRecord.deleteOne(db, key: d.id) }
            try db.execute(sql: "DELETE FROM form WHERE substr(id, 1, ?) = ?", arguments: [editDraftPrefix.count, editDraftPrefix])
            for d in deletes { try db.execute(sql: "DELETE FROM attachment_delete WHERE id = ?", arguments: [d.id]) }
            return .discarded(blobIds: files.map(\.id))
        }
    }

    /// The records of one related table that belong to a parent: the cached ones whose key column names it, and this
    /// account's unsent inserts into the table. A cached record with an unsent edit shows the edit.
    func relatedRows(collectionId: String, link: RelatedLink, parentId: String, ownQueued: [QueueRecord]) async throws -> [RelatedRow] {
        let needle = RelatedLinks.searchText(parentId)
        let cached = try await queue.read { db in
            try FeatureRecord.filter(Column("collectionId") == collectionId && Column("dataLayerId") == link.dataLayerId
                                     && Column("layerKey") == link.childLayerKey && Column("featureJson").like("%" + needle + "%")).fetchAll(db)
        }
        var rows: [RelatedRow] = []
        var seen = Set<String>()
        let editsByRecord = Dictionary(grouping: ownQueued.filter { $0.op == "update" && $0.dataLayerId == link.dataLayerId && $0.layerKey == link.childLayerKey },
                                       by: \.globalId)
        let deleted = Set(ownQueued.filter { $0.op == "delete" && $0.dataLayerId == link.dataLayerId && $0.layerKey == link.childLayerKey }.map(\.globalId))
        for row in cached {
            guard !deleted.contains(row.globalId), case .object(let f)? = JSONValue.parse(row.featureJson),
                  var props = f["properties"]?.objectValue, RelatedLinks.belongsTo(props, link: link, parentId: parentId) else { continue }
            var edited = false
            for edit in (editsByRecord[row.globalId] ?? []).sorted(by: { $0.queuedAt < $1.queuedAt }) {
                if let changed = edit.propertiesJson.flatMap({ JSONValue.parse($0) })?.objectValue { for (k, v) in changed { props[k] = v }; edited = true }
            }
            if seen.insert(row.globalId).inserted { rows.append(RelatedRow(globalId: row.globalId, properties: props, pending: edited)) }
        }
        for q in ownQueued where q.op == "insert" && q.dataLayerId == link.dataLayerId && q.layerKey == link.childLayerKey {
            guard let props = q.propertiesJson.flatMap({ JSONValue.parse($0) })?.objectValue,
                  RelatedLinks.belongsTo(props, link: link, parentId: parentId), seen.insert(q.globalId).inserted else { continue }
            rows.append(RelatedRow(globalId: q.globalId, properties: props, pending: true))
        }
        return rows
    }

    /// A copy of a feature found by its id alone, for when the exact key (layer and id) finds nothing: the id in any
    /// layer of the collection, in any letter case, or named inside the stored feature itself (`_global_id` or `id`).
    func locateFeature(collectionId: String, globalId: String) async throws -> FeatureRecord? {
        try await queue.read { db in
            // The id itself first, so rows that merely mention it (children carrying their parent's id) cannot crowd it out.
            let exact = try FeatureRecord.filter(Column("collectionId") == collectionId && Column("globalId").collating(.nocase) == globalId)
                .limit(1).fetchOne(db)
            if let exact { return exact }
            let rows = try FeatureRecord.filter(Column("collectionId") == collectionId && Column("featureJson").like("%" + globalId + "%"))
                .limit(200).fetchAll(db)
            return rows.first { Self.names(globalId, in: $0) }
        }
    }

    private static func names(_ id: String, in row: FeatureRecord) -> Bool {
        if row.globalId.caseInsensitiveCompare(id) == .orderedSame { return true }
        guard let f = JSONValue.parse(row.featureJson) else { return false }
        let own = f["properties"]?["_global_id"]?.stringValue ?? f["id"]?.stringValue
        return own?.caseInsensitiveCompare(id) == .orderedSame
    }

    func feature(collectionId: String, dataLayerId: String, layerKey: String, globalId: String) async throws -> FeatureRecord? {
        try await queue.read { db in
            // A filter, not a key lookup: a table that is not there throws, where a key lookup stops the app.
            try FeatureRecord.fetchOne(db, sql: "SELECT * FROM feature WHERE collectionId = ? AND dataLayerId = ? AND layerKey = ? AND globalId = ?",
                                       arguments: [collectionId, dataLayerId, layerKey, globalId])
        }
    }

    // MARK: captured files

    func saveBlob(_ row: BlobRecord) async throws { try await queue.write { db in try row.save(db) } }

    func blob(id: String) async throws -> BlobRecord? { try await queue.read { db in try BlobRecord.fetchOne(db, key: id) } }

    func blobs(collectionId: String, dataLayerId: String, layerKey: String, globalId: String) async throws -> [BlobRecord] {
        try await queue.read { db in
            try BlobRecord.filter(Column("collectionId") == collectionId && Column("dataLayerId") == dataLayerId
                                  && Column("layerKey") == layerKey && Column("globalId") == globalId)
                .order(Column("capturedAt"), Column("id")).fetchAll(db)
        }
    }

    /// Every file of this account on this portal still on the phone, across collections.
    func blobs(scope: AccountScope) async throws -> [BlobRecord] {
        try await queue.read { db in
            try BlobRecord.filter(Column("ownerUserId") == scope.userId && Column("portal") == scope.portal)
                .order(Column("capturedAt"), Column("id")).fetchAll(db)
        }
    }

    func blobs(collectionId: String) async throws -> [BlobRecord] {
        try await queue.read { db in try BlobRecord.filter(Column("collectionId") == collectionId).fetchAll(db) }
    }

    /// What this phone saved in the collection since `since` (ISO, UTC), newest first.
    func submissions(collectionId: String, since: String) async throws -> [SubmissionRecord] {
        try await queue.read { db in
            try SubmissionRecord.filter(Column("collectionId") == collectionId && Column("at") >= since)
                .order(Column("at").desc).fetchAll(db)
        }
    }

    // MARK: queued attachment deletes

    /// Queue the delete of one attachment; deleting the same one twice is the same as once.
    func enqueueAttachmentDelete(_ row: AttachmentDeleteRecord) async throws {
        try await queue.write { db in
            try db.execute(sql: """
                INSERT OR IGNORE INTO attachment_delete (id, collectionId, dataLayerId, layerKey, globalId, fileName, mimeType, queuedAt,
                                                        ownerUserId, portal, state, retryCount, lastAttemptAt, failureJson)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, NULL)
                """, arguments: [row.id, row.collectionId, row.dataLayerId, row.layerKey, row.globalId, row.fileName, row.mimeType,
                                    row.queuedAt, row.ownerUserId, row.portal, BlobStates.pending])
        }
    }

    func attachmentDeletes(collectionId: String) async throws -> [AttachmentDeleteRecord] {
        try await queue.read { db in
            try AttachmentDeleteRecord.filter(Column("collectionId") == collectionId).order(Column("queuedAt"), Column("id")).fetchAll(db)
        }
    }

    /// The queued deletes for one feature (any state), so its strip can hide them.
    func attachmentDeletes(collectionId: String, dataLayerId: String, layerKey: String, globalId: String) async throws -> [AttachmentDeleteRecord] {
        try await queue.read { db in
            try AttachmentDeleteRecord.filter(Column("collectionId") == collectionId && Column("dataLayerId") == dataLayerId
                                              && Column("layerKey") == layerKey && Column("globalId") == globalId).fetchAll(db)
        }
    }

    func claimAttachmentDelete(id: String, expectedState: String, expectedAttemptAt: String?, attemptAt: String) async throws -> Bool {
        try await queue.write { db in
            try db.execute(sql: "UPDATE attachment_delete SET state = 'uploading', lastAttemptAt = ? WHERE id = ? AND state = ? AND lastAttemptAt IS ?",
                           arguments: [attemptAt, id, expectedState, expectedAttemptAt])
            return db.changesCount == 1
        }
    }

    func settleAttachmentDelete(id: String, state: String, retryCount: Int, failureJson: String?, attemptAt: String?) async throws {
        try await queue.write { db in
            try db.execute(sql: "UPDATE attachment_delete SET state = ?, retryCount = ?, failureJson = ?, lastAttemptAt = ? WHERE id = ?",
                           arguments: [state, retryCount, failureJson, attemptAt, id])
        }
    }

    func removeAttachmentDelete(id: String) async throws {
        try await queue.write { db in try db.execute(sql: "DELETE FROM attachment_delete WHERE id = ?", arguments: [id]) }
    }

    /// Every stored text that can name a file by id: kept edits (not the cached form definitions), drafts and queued rows.
    func keptTexts() async throws -> [String] {
        try await queue.read { db in
            try String.fetchAll(db, sql: """
                SELECT schemaJson FROM form WHERE substr(id, 1, 10) = 'editdraft/'
                UNION ALL SELECT responseJson FROM draft UNION ALL SELECT COALESCE(propertiesJson, '') FROM queue
                """)
        }
    }

    func allBlobIds() async throws -> [String] {
        try await queue.read { db in try String.fetchAll(db, sql: "SELECT id FROM blob") }
    }

    /// Held form files captured before [before] (an ISO instant) whose feature has neither a draft nor a queued record.
    /// Only held ones: a photo that is pending, uploading or failed is waiting to be sent, and the record-first send
    /// deletes the queue row while its photos are still on the phone, so "no queue row" says nothing about them.
    func orphanedFormBlobIds(before: String) async throws -> [String] {
        try await queue.read { db in try Self.orphanedFormBlobIds(db, before: before) }
    }

    /// Compared without regard to letter case: an id is the same record in either.
    static func orphanedFormBlobIds(_ db: Database, before: String) throws -> [String] {
        try String.fetchAll(db, sql: """
            SELECT id FROM blob WHERE fieldKey IS NOT NULL AND state = 'held' AND julianday(capturedAt) < julianday(?)
            AND lower(globalId) NOT IN (SELECT lower(id) FROM draft) AND lower(globalId) NOT IN (SELECT lower(globalId) FROM queue)
            AND NOT EXISTS (SELECT 1 FROM form WHERE substr(form.id, 1, 10) = 'editdraft/'
                AND (instr(form.schemaJson, blob.id) > 0
                     OR lower(form.id) = lower('editdraft/' || blob.portal || '/' || blob.ownerUserId || '/' || blob.collectionId || '/' || blob.dataLayerId || '/' || blob.layerKey || '/' || blob.globalId)))
            """, arguments: [before])
    }

    /// Held layer attachments with no draft behind them, captured before [before] (an ISO instant): left by an edit the
    /// system killed. The age keeps a restored edit's files safe. Compared without regard to letter case.
    func orphanedHeldAttachmentIds(before: String) async throws -> [String] {
        try await queue.read { db in try Self.orphanedHeldAttachmentIds(db, before: before) }
    }

    static func orphanedHeldAttachmentIds(_ db: Database, before: String) throws -> [String] {
        try String.fetchAll(db, sql: """
            SELECT id FROM blob WHERE fieldKey IS NULL AND state = 'held' AND julianday(capturedAt) < julianday(?)
            AND lower(globalId) NOT IN (SELECT lower(id) FROM draft)
            AND NOT EXISTS (SELECT 1 FROM form WHERE substr(form.id, 1, 10) = 'editdraft/'
                AND (instr(form.schemaJson, blob.id) > 0
                     OR lower(form.id) = lower('editdraft/' || blob.portal || '/' || blob.ownerUserId || '/' || blob.collectionId || '/' || blob.dataLayerId || '/' || blob.layerKey || '/' || blob.globalId)))
            """, arguments: [before])
    }

    /// Remove a file's row unless a drain is sending it right now. True when the row went; false when the drain has it
    /// (it would register on the portal anyway) or it is already gone.
    func deleteBlobRowUnlessSending(id: String) async throws -> Bool {
        try await queue.write { db in
            try db.execute(sql: "DELETE FROM blob WHERE id = ? AND state != 'uploading'", arguments: [id])
            return db.changesCount == 1
        }
    }

    /// Forget what this phone saved, for records that never left it.
    func deleteSubmissions(ids: [String]) async throws {
        guard !ids.isEmpty else { return }
        try await queue.write { db in
            for id in ids { try db.execute(sql: "DELETE FROM submission WHERE id = ?", arguments: [id]) }
        }
    }

    func deleteBlobRow(id: String) async throws {
        try await queue.write { db in try db.execute(sql: "DELETE FROM blob WHERE id = ?", arguments: [id]) }
    }

    /// Take a file for sending: true only for the one drain whose view of its state and last attempt is still current.
    func claimBlob(id: String, expectedState: String, expectedAttemptAt: String?, attemptAt: String) async throws -> Bool {
        try await queue.write { db in
            try db.execute(sql: "UPDATE blob SET state = 'uploading', lastAttemptAt = ? WHERE id = ? AND state = ? AND lastAttemptAt IS ?",
                           arguments: [attemptAt, id, expectedState, expectedAttemptAt])
            return db.changesCount == 1
        }
    }

    /// Set a file's state with its attempt count, last failure and attempt time in one step.
    func settleBlob(id: String, state: String, retryCount: Int, failureJson: String?, attemptAt: String?) async throws {
        try await queue.write { db in
            try db.execute(sql: "UPDATE blob SET state = ?, retryCount = ?, failureJson = ?, lastAttemptAt = ? WHERE id = ?",
                           arguments: [state, retryCount, failureJson, attemptAt, id])
        }
    }

    func setBlobState(id: String, state: String) async throws {
        try await queue.write { db in try db.execute(sql: "UPDATE blob SET state = ? WHERE id = ?", arguments: [state, id]) }
    }

    func setBlobStorage(id: String, key: String, url: String, at: String) async throws {
        try await queue.write { db in
            try db.execute(sql: "UPDATE blob SET storageKey = ?, storageUrl = ?, storedAt = ? WHERE id = ?", arguments: [key, url, at, id])
        }
    }

    /// Queue a new feature and drop the draft it came from in one step, so a kill between the two can neither
    /// lose the record nor leave a draft that would be submitted again.
    /// The files held for this feature are released in the same step: they may be sent now, and never before the
    /// insert is queued (a drain in between would send the record without them).
    func enqueueInsert(_ row: QueueRecord, deletingDraft draftId: String) async throws {
        try await queue.write { db in
            try row.insert(db)
            try SubmissionRecord.saved(row, in: db)
            _ = try DraftRecord.deleteOne(db, key: draftId)
            try db.execute(sql: """
                UPDATE blob SET state = 'pending'
                WHERE collectionId = ? AND dataLayerId = ? AND layerKey = ? AND globalId = ? AND state = 'held'
                """, arguments: [row.collectionId, row.dataLayerId, row.layerKey, row.globalId])
        }
    }

    /// Undo for the record just saved: drop this account's queued insert for the feature, and its entry in Recent, but only
    /// while it is still waiting. A row a drain is sending, or may already have sent, stays. Returns the row that went.
    func undoInsert(collectionId: String, dataLayerId: String, layerKey: String, globalId: String, scope: AccountScope) async throws -> QueueRecord? {
        try await queue.write { db in
            let rows = try QueueRecord.fetchAll(db, sql: """
                SELECT * FROM queue WHERE collectionId = ? AND dataLayerId = ? AND layerKey = ? AND globalId = ? AND op = 'insert'
                """, arguments: [collectionId, dataLayerId, layerKey, globalId])
            guard let row = rows.first, scope.ownsQueueRow(row), row.syncStatus != "syncing", !row.mayHaveReachedServer else { return nil }
            try db.execute(sql: "DELETE FROM queue WHERE collectionId = ? AND id = ? AND syncStatus != 'syncing'", arguments: [collectionId, row.id])
            guard db.changesCount == 1 else { return nil }
            _ = try SubmissionRecord.deleteOne(db, key: SubmissionRecord.idOf(collectionId, dataLayerId, layerKey, globalId))
            return row
        }
    }
}

// MARK: attachments of an existing feature

extension FieldDatabase {
    /// Release the record's own photos held for an edit, so the blob pass may send them. The feature is already on the
    /// portal (or its insert is queued ahead of them), so they need no queued row of their own.
    func releaseAttachments(collectionId: String, dataLayerId: String, layerKey: String, globalId: String, scope: AccountScope,
                            only: Set<String>? = nil) async throws {
        try await queue.write { db in
            try Self.release(db, collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: globalId,
                             scope: scope, formFiles: false, only: only)
            // Photos alone queue no update, so Recent is told here: a failed upload still shows there.
            try SubmissionRecord.photosAdded(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey,
                                             globalId: globalId, scope: scope, in: db)
        }
    }

    /// Only this account's own files, on its portal, as the Android release does.
    static func release(_ db: Database, collectionId: String, dataLayerId: String, layerKey: String, globalId: String,
                        scope: AccountScope, formFiles: Bool, only: Set<String>? = nil) throws {
        if let only {
            let ids = try String.fetchAll(db, sql: """
                SELECT id FROM blob
                WHERE collectionId = ? AND dataLayerId = ? AND layerKey = ? AND globalId = ? AND fieldKey IS \(formFiles ? "NOT " : "")NULL
                  AND state = 'held' AND ownerUserId = ? AND portal = ?
                """, arguments: [collectionId, dataLayerId, layerKey, globalId, scope.userId, scope.portal])
            for id in ids where only.contains(id) {
                try db.execute(sql: "UPDATE blob SET state = 'pending' WHERE id = ? AND state = 'held'", arguments: [id])
            }
            return
        }
        try db.execute(sql: """
            UPDATE blob SET state = 'pending'
            WHERE collectionId = ? AND dataLayerId = ? AND layerKey = ? AND globalId = ? AND fieldKey IS \(formFiles ? "NOT " : "")NULL
              AND state = 'held' AND ownerUserId = ? AND portal = ?
            """, arguments: [collectionId, dataLayerId, layerKey, globalId, scope.userId, scope.portal])
    }
}

// MARK: queued edits

extension FieldDatabase {
    /// This feature's queued rows, oldest first.
    func queuedRows(feature edit: FeatureEdit) async throws -> [QueueRecord] {
        try await queue.read { db in
            try QueueRecord.fetchAll(db, sql: """
                SELECT * FROM queue WHERE collectionId = ? AND dataLayerId = ? AND layerKey = ? AND globalId = ? ORDER BY queuedAt
                """, arguments: [edit.collectionId, edit.dataLayerId, edit.layerKey, edit.globalId])
        }
    }

    /// Write an edit's rows and its submission note in one step, only if the rows it read are still as they were
    /// (same status and attempt time). Returns false when they moved, so the caller reads again.
    @discardableResult
    func writeEdit(add: QueueRecord?, replacing read: [QueueRecord], removing ids: [String], logAs: QueueRecord?,
                   forgetting edit: FeatureEdit? = nil, releasing: FeatureEdit? = nil, clearingForm: String? = nil,
                   clearingGuard: DraftGuard? = nil) async throws -> Bool {
        try await queue.write { db in
            for row in read {
                guard let now = try QueueRecord.fetchOne(db, sql: "SELECT * FROM queue WHERE collectionId = ? AND id = ?", arguments: [row.collectionId, row.id]),
                      now.syncStatus == row.syncStatus, now.lastAttemptAt == row.lastAttemptAt, now.mayHaveReachedServer == row.mayHaveReachedServer
                else { return false }
            }
            for id in ids { try db.execute(sql: "DELETE FROM queue WHERE id = ?", arguments: [id]) }
            if let add { try add.save(db) }
            if let e = releasing, let r = e.releasing {
                if r.attachments { try Self.release(db, collectionId: e.collectionId, dataLayerId: e.dataLayerId, layerKey: e.layerKey, globalId: e.globalId, scope: e.scope, formFiles: false, only: r.only) }
                if r.formFiles { try Self.release(db, collectionId: e.collectionId, dataLayerId: e.dataLayerId, layerKey: e.layerKey, globalId: e.globalId, scope: e.scope, formFiles: true, only: r.only) }
            }
            if let logAs { try SubmissionRecord.saved(logAs, in: db) }
            if let clearingForm {
                if let g = clearingGuard {
                    _ = try Self.placeEditDraft(db, key: clearingForm, tail: g.tail, mine: g.mine, draft: nil, at: ISO8601DateFormatter().string(from: Date()))
                } else {
                    try db.execute(sql: "DELETE FROM form WHERE id = ?", arguments: [clearingForm])
                }
            }
            if let edit {
                // Nothing is left to send for a feature that was only ever on this phone: forget it was saved.
                try db.execute(sql: "DELETE FROM submission WHERE id = ?",
                               arguments: [SubmissionRecord.idOf(edit.collectionId, edit.dataLayerId, edit.layerKey, edit.globalId)])
            }
            return true
        }
    }
}

extension FieldDatabase {
    /// After an update landed: this account's other queued rows of the same feature that were queued after it and still
    /// wait, and that carry a base, were authored on top of it, so they now carry the version it wrote. A row queued
    /// earlier, by another account or without a base keeps its own (Android `FeatureHeadRebase.rowsToRebase`).
    func rebaseQueuedRows(after landed: QueueRecord, head: String) async throws {
        guard let owner = landed.ownerUserId else { return }
        try await queue.write { db in
            try db.execute(sql: """
                UPDATE queue SET baseObservationId = ?
                WHERE collectionId = ? AND dataLayerId = ? AND layerKey = ? AND globalId = ? AND ownerUserId = ? AND portal IS ?
                  AND queuedAt > ? AND baseObservationId IS NOT NULL AND syncStatus IN ('pending', 'failed') AND id != ?
                """, arguments: [head, landed.collectionId, landed.dataLayerId, landed.layerKey, landed.globalId, owner, landed.portal,
                                 landed.queuedAt, landed.id])
        }
    }

    /// A write has landed. In one step: each uploaded file of an entry (named by `ids`) takes its placeholder's place, as a
    /// descriptor, in this feature's other unsent writes, and the file's row is dropped. A write never loses a file another
    /// write still names, and never keeps a placeholder for a file that has gone up.
    func entryFilesLanded(of landed: QueueRecord, ids: [String]) async throws {
        try await queue.write { db in
            let files = try BlobRecord.filter(ids.contains(Column("id"))).fetchAll(db)
                .filter { ($0.fieldKey ?? "").contains("[") && $0.storageKey != nil && $0.storageUrl != nil }
            if files.isEmpty { return }
            var descriptors: [String: JSONValue] = [:]
            for f in files {
                descriptors[f.id] = .object([
                    "name": .string(f.fileName), "mimeType": .string(f.mimeType), "sizeBytes": .number(Double(f.sizeBytes)),
                    "url": .string(f.storageUrl ?? ""), "key": .string(f.storageKey ?? ""),
                ])
            }
            let others = try QueueRecord.fetchAll(db, sql: """
                SELECT * FROM queue WHERE collectionId = ? AND dataLayerId = ? AND layerKey = ? AND globalId = ? AND id != ?
                """, arguments: [landed.collectionId, landed.dataLayerId, landed.layerKey, landed.globalId, landed.id])
            for var other in others {
                guard let text = other.propertiesJson, case .object(let props)? = JSONValue.parse(text) else { continue }
                let next = PendingFiles.resolveAll(props, descriptors)
                if next != props {
                    other.propertiesJson = JSONValue.object(next).jsonString
                    try other.save(db)
                }
            }
            for f in files { try db.execute(sql: "DELETE FROM blob WHERE id = ?", arguments: [f.id]) }
        }
    }
}

