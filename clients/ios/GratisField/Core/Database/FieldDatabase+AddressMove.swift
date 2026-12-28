// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import GRDB

/// One collection with this person's unsent work filed under a portal address other than the current one.
struct FiledElsewhere: Hashable {
    let collectionId: String
    let portal: String
}

/// A queued write, by what it needs permission for: where it goes and what it does ("insert", "update" or "delete").
struct QueuedNeed: Equatable {
    let dataLayerId: String
    let layerKey: String
    let op: String
}

/// When a row marked as being sent counts as abandoned. The same rule as `isQueueRowClaimable` in shared-types: a claim older
/// than two minutes (or with no readable time) can be taken again, so a send cut short by the app being killed does not hold
/// its row for ever.
enum QueueClaim {
    static let staleMs: Double = 120_000

    static func isFresh(lastAttemptAt: String?, nowMs: Double) -> Bool {
        guard let lastAttemptAt, let at = SubmissionRecord.stampDate(lastAttemptAt) else { return false }
        return nowMs - at.timeIntervalSince1970 * 1000 < staleMs
    }
}

/// Work (unsent edits, drafts, photos, photo deletes, kept edits) is filed under the portal address it was made on. When the
/// same portal answers at a new address, that work would stay hidden. These queries find it and, once the person has agreed
/// and the new address has been checked, re-file it. Every id stays as it was, so a record sent twice is still one record.
/// Same rules as Android's `AddressMoveDao`.
extension FieldDatabase {
    func filedElsewhere(userId: String, portal: String) async throws -> [FiledElsewhere] {
        try await queue.read { db in
            let sql = ["queue", "draft", "blob", "attachment_delete"].map {
                "SELECT collectionId, portal FROM \($0) WHERE ownerUserId = ?1 AND portal IS NOT NULL AND portal != ?2"
            }.joined(separator: " UNION ")
            return try Row.fetchAll(db, sql: sql, arguments: [userId, portal]).map {
                FiledElsewhere(collectionId: $0["collectionId"], portal: $0["portal"])
            }
        }
    }

    func queuedNeeds(userId: String, from: String, collectionId: String) async throws -> [QueuedNeed] {
        try await queue.read { db in
            let writes = try Row.fetchAll(db, sql: """
                SELECT dataLayerId, layerKey, op FROM queue WHERE ownerUserId = ? AND portal = ? AND collectionId = ?
                """, arguments: [userId, from, collectionId])
            let deletes = try Row.fetchAll(db, sql: """
                SELECT dataLayerId, layerKey, 'update' AS op FROM attachment_delete WHERE ownerUserId = ? AND portal = ? AND collectionId = ?
                """, arguments: [userId, from, collectionId])
            return (writes + deletes).map { QueuedNeed(dataLayerId: $0["dataLayerId"], layerKey: $0["layerKey"], op: $0["op"]) }
        }
    }

    /// Drafts and photos waiting under `from` for this collection.
    func draftsAndPhotos(userId: String, from: String, collectionId: String) async throws -> Int {
        try await queue.read { db in
            let drafts = try Int.fetchOne(db, sql: "SELECT COUNT(*) FROM draft WHERE ownerUserId = ? AND portal = ? AND collectionId = ?",
                                          arguments: [userId, from, collectionId]) ?? 0
            let blobs = try Int.fetchOne(db, sql: "SELECT COUNT(*) FROM blob WHERE ownerUserId = ? AND portal = ? AND collectionId = ?",
                                         arguments: [userId, from, collectionId]) ?? 0
            return drafts + blobs
        }
    }

    /// Whether a write is being sent right now (tried within the claim time). It may already have reached the old address, so
    /// that collection waits for the next look. A claim left by a kill is not "now": that row can move, and the drain at the new
    /// address finds out whether it already landed before it sends it again.
    func isSending(userId: String, from: String, collectionId: String, nowMs: Double) async throws -> Bool {
        try await queue.read { db in try Self.isSending(db, userId: userId, from: from, collectionId: collectionId, nowMs: nowMs) }
    }

    private static func isSending(_ db: Database, userId: String, from: String, collectionId: String, nowMs: Double) throws -> Bool {
        let attempts = try String?.fetchAll(db, sql: """
            SELECT lastAttemptAt FROM queue WHERE ownerUserId = ? AND portal = ? AND collectionId = ? AND syncStatus = 'syncing'
            """, arguments: [userId, from, collectionId])
        return attempts.contains { QueueClaim.isFresh(lastAttemptAt: $0, nowMs: nowMs) }
    }

    /// Kept edits, as their keys; the portal in a key can hold slashes, so the caller reads it with the user id.
    func keptEditKeys() async throws -> [String] {
        try await queue.read { db in
            try String.fetchAll(db, sql: "SELECT id FROM form WHERE substr(id, 1, 10) = 'editdraft/'")
        }
    }

    func forms(withPrefix prefix: String) async throws -> [FormRecord] {
        try await queue.read { db in
            try FormRecord.fetchAll(db, sql: "SELECT * FROM form WHERE substr(id, 1, length(?1)) = ?1", arguments: [prefix])
        }
    }

    func deleteForm(id: String) async throws {
        try await queue.write { db in _ = try FormRecord.deleteOne(db, key: id) }
    }

    /// Re-file one collection's work for `userId` from `from` to `to`, all or nothing. The ids of rows are not touched. False,
    /// changing nothing, when a write started sending after the question was asked.
    func moveWork(userId: String, from: String, to: String, collectionId: String, nowMs: Double) async throws -> Bool {
        try await queue.write { db in
            if try Self.isSending(db, userId: userId, from: from, collectionId: collectionId, nowMs: nowMs) { return false }
            let args: StatementArguments = [to, userId, from, collectionId]
            for table in ["queue", "draft", "blob", "attachment_delete", "submission"] {
                try db.execute(sql: "UPDATE \(table) SET portal = ?1 WHERE ownerUserId = ?2 AND portal = ?3 AND collectionId = ?4", arguments: args)
            }
            try db.execute(sql: "UPDATE collection SET portal = ?1 WHERE id = ?4 AND ownerUserId = ?2 AND portal = ?3", arguments: args)
            let oldPrefix = EditDraft.prefix(scope: AccountScope(userId: userId, portal: from), collectionId: collectionId)
            let newPrefix = EditDraft.prefix(scope: AccountScope(userId: userId, portal: to), collectionId: collectionId)
            // A row already under the new name stays as it is.
            try db.execute(sql: """
                UPDATE OR IGNORE form SET id = ?1 || substr(id, length(?2) + 1) WHERE substr(id, 1, length(?2)) = ?2
                """, arguments: [newPrefix, oldPrefix])
            // What is left under the old name already has a kept edit under the new one. The same text is a plain copy and goes.
            // A different text is another version of that record's edit: it stays where it is, never deleted, and the Outbox says so.
            let left = try FormRecord.fetchAll(db, sql: "SELECT * FROM form WHERE substr(id, 1, length(?1)) = ?1", arguments: [oldPrefix])
            for old in left {
                let key = newPrefix + String(old.id.dropFirst(oldPrefix.count))
                if let current = try FormRecord.fetchOne(db, key: key), EditDraft.sameText(current.schemaJson, old.schemaJson) {
                    _ = try FormRecord.deleteOne(db, key: old.id)
                }
            }
            return true
        }
    }

    func keptEdit(id: String) async throws -> FormRecord? {
        try await queue.read { db in try FormRecord.fetchOne(db, key: id) }
    }

    /// One record with a different kept edit under each address: `oldKey` under the earlier one, `newKey` under the current one.
    struct OtherVersion: Equatable {
        let oldKey: String
        let newKey: String
    }

    /// The records of `userId` that have a kept edit under `from` and a different kept edit under `to`.
    func otherVersions(userId: String, from: String, to: String) async throws -> [OtherVersion] {
        try await queue.read { db in try Self.otherVersions(db, userId: userId, from: from, to: to) }
    }

    private static func otherVersions(_ db: Database, userId: String, from: String, to: String) throws -> [OtherVersion] {
        let oldRoot = EditDraft.prefix(scope: AccountScope(userId: userId, portal: from))
        let newRoot = EditDraft.prefix(scope: AccountScope(userId: userId, portal: to))
        let rows = try FormRecord.fetchAll(db, sql: "SELECT * FROM form WHERE substr(id, 1, length(?1)) = ?1", arguments: [oldRoot])
        return try rows.compactMap { old in
            let key = newRoot + String(old.id.dropFirst(oldRoot.count))
            guard let current = try FormRecord.fetchOne(db, key: key), !EditDraft.sameText(current.schemaJson, old.schemaJson) else { return nil }
            return OtherVersion(oldKey: old.id, newKey: key)
        }
    }

    /// Trade the two versions of each such record, so the one that was kept aside becomes the one the record opens with.
    /// A record whose kept edit is in `open` (an edit screen holds it and will write it) is left alone. Returns how many were traded.
    func swapOtherVersions(userId: String, from: String, to: String, at: String, open: Set<String> = []) async throws -> Int {
        try await queue.write { db in
            let pairs = try Self.otherVersions(db, userId: userId, from: from, to: to)
                .filter { !open.contains($0.oldKey) && !open.contains($0.newKey) }
            for pair in pairs {
                guard var old = try FormRecord.fetchOne(db, key: pair.oldKey), var current = try FormRecord.fetchOne(db, key: pair.newKey) else { continue }
                let oldJson = old.schemaJson
                old.schemaJson = current.schemaJson
                old.cachedAt = at
                current.schemaJson = oldJson
                current.cachedAt = at
                try old.update(db)
                try current.update(db)
            }
            return pairs.count
        }
    }
}
