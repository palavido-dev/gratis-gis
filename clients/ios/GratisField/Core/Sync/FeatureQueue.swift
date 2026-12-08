// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import GRDB

/// What to queue for one feature. Mirrors Android's `FeatureEdit`.
struct FeatureEdit: Equatable {
    var collectionId: String
    /// insert, update or delete.
    var op: String
    var dataLayerId: String
    var layerKey: String
    var globalId: String
    var geometry: JSONValue?
    var properties: JSONValue?
    var schemaHash: String
    var scope: AccountScope
    /// `_observation_id` of the feature as read when the edit was made. Nil for an insert.
    var baseObservationId: String?
}

enum EnqueueResult: Equatable {
    case queued
    /// Merged into this feature's outstanding row.
    case folded
    /// An unsent insert followed by a delete leaves nothing to send.
    case annihilated
}

/// The engine's rule for merging a feature's outstanding edits with a new one (`queue.foldChain`).
protocol FoldEngine {
    /// The merged edit, or nil when the chain cancels out (an insert then a delete).
    func foldChain(_ chain: [FoldLink]) async throws -> FoldLink?
}

struct FoldLink: Equatable {
    var op: String
    var geometry: JSONValue?
    var properties: JSONValue?
}

struct FieldEngineFold: FoldEngine {
    let engine: FieldEngine

    func foldChain(_ chain: [FoldLink]) async throws -> FoldLink? {
        let links: [JSONValue] = chain.map {
            .object(["op": .string($0.op), "geometry": $0.geometry ?? .null, "properties": $0.properties ?? .null])
        }
        let folded = try await engine.callJSON("queue.foldChain", .object(["chain": .array(links)]))
        if folded["kind"]?.stringValue == "annihilated" { return nil }
        guard let edit = folded["edit"], let op = edit["op"]?.stringValue else {
            throw FieldEngineError.badEnvelope("queue.foldChain returned no edit")
        }
        func nonNull(_ v: JSONValue?) -> JSONValue? { if case .null? = v { return nil } else { return v } }
        return FoldLink(op: op, geometry: nonNull(edit["geometry"]), properties: nonNull(edit["properties"]))
    }
}

/// Queues one field edit, folding it into the feature's outstanding row when there is one. Mirrors Android's
/// `FeatureQueue` and the web's `enqueueEdit`: the merge is the engine's, the surviving row keeps the oldest row's id
/// and time, and an insert followed by a delete leaves nothing.
struct FeatureQueue {
    let db: FieldDatabase
    let engine: FoldEngine
    var now: () -> Date = Date.init

    /// The fold is read, worked out by the engine and written in separate steps, so a drain can claim a row in
    /// between. The write only lands when the rows are as they were read; otherwise it starts again, and the claimed
    /// row is no longer foldable, so the edit becomes its own row.
    @discardableResult
    func enqueue(_ edit: FeatureEdit) async throws -> EnqueueResult {
        for _ in 0..<5 {
            if let result = try await attempt(edit) { return result }
        }
        throw FieldEngineError.badEnvelope("The queue kept changing while an edit was being saved")
    }

    /// Rows a drain has sent may be on the server, so nothing folds into one. Only this account's own rows fold.
    static func foldable(_ rows: [QueueRecord], for edit: FeatureEdit) -> [QueueRecord] {
        rows.filter { row in
            (row.syncStatus == "pending" || row.syncStatus == "failed") && !row.mayHaveReachedServer
                && (row.portal == nil || row.portal == edit.scope.portal) && row.ownerUserId == edit.scope.userId
        }.sorted { $0.queuedAt < $1.queuedAt }
    }

    private func attempt(_ edit: FeatureEdit) async throws -> EnqueueResult? {
        let rows = try await db.queuedRows(feature: edit)
        let chain = Self.foldable(rows, for: edit)
        let at = SubmissionRecord.stamp(now())
        if chain.isEmpty {
            let row = QueueRecord(
                id: UUID().uuidString, collectionId: edit.collectionId, op: edit.op, dataLayerId: edit.dataLayerId, layerKey: edit.layerKey,
                globalId: edit.globalId, geometryJson: edit.geometry.flatMap(Self.shape)?.jsonString, propertiesJson: edit.properties?.jsonString,
                queuedAt: at, schemaHash: edit.schemaHash, syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil,
                ownerUserId: edit.scope.userId, baseObservationId: edit.baseObservationId, conflictCurrentJson: nil, portal: edit.scope.portal,
                mayHaveReachedServer: false)
            try await db.writeEdit(add: row, replacing: [], removing: [], logAs: row)
            return .queued
        }
        var links = chain.map {
            FoldLink(op: $0.op, geometry: $0.geometryJson.flatMap { JSONValue.parse($0) }, properties: $0.propertiesJson.flatMap { JSONValue.parse($0) })
        }
        links.append(FoldLink(op: edit.op, geometry: edit.geometry, properties: edit.properties))
        let keep = chain[0]
        guard let merged = try await engine.foldChain(links) else {
            let landed = try await db.writeEdit(add: nil, replacing: chain, removing: chain.map(\.id), logAs: nil, forgetting: edit)
            return landed ? .annihilated : nil
        }
        var next = keep
        next.op = merged.op
        next.geometryJson = merged.geometry.flatMap(Self.shape)?.jsonString
        next.propertiesJson = merged.properties?.jsonString
        next.schemaHash = edit.schemaHash
        next.syncStatus = "pending"
        next.failureJson = nil
        next.lastAttemptAt = nil
        next.retryCount = nil
        next.conflictCurrentJson = nil
        // The oldest row's base stays: the chain as a whole was captured against the state that row read.
        next.baseObservationId = keep.baseObservationId
        let landed = try await db.writeEdit(add: next, replacing: chain, removing: chain.dropFirst().map(\.id), logAs: next)
        return landed ? .folded : nil
    }

    private static func shape(_ v: JSONValue) -> JSONValue? { if case .null = v { return nil } else { return v } }
}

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
                   forgetting edit: FeatureEdit? = nil) async throws -> Bool {
        try await queue.write { db in
            for row in read {
                guard let now = try QueueRecord.fetchOne(db, key: ["collectionId": row.collectionId, "id": row.id]),
                      now.syncStatus == row.syncStatus, now.lastAttemptAt == row.lastAttemptAt, now.mayHaveReachedServer == row.mayHaveReachedServer
                else { return false }
            }
            for id in ids { try db.execute(sql: "DELETE FROM queue WHERE id = ?", arguments: [id]) }
            if let add { try add.save(db) }
            if let logAs { try SubmissionRecord.saved(logAs, in: db) }
            if let edit {
                // Nothing is left to send for a feature that was only ever on this phone: forget it was saved.
                try db.execute(sql: "DELETE FROM submission WHERE id = ?",
                               arguments: [SubmissionRecord.idOf(edit.collectionId, edit.dataLayerId, edit.layerKey, edit.globalId)])
            }
            return true
        }
    }
}
