// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import GRDB

/// Which stored row an edit screen may write over: the one that carries its own edit id.
struct DraftGuard: Equatable {
    /// What follows the portal in a record's key (the same at every address of one person's edit of one record).
    var tail: String
    /// The id the screen's edit began with.
    var mine: String
}

/// Where a guarded write of a kept edit went.
enum DraftPlace: Equatable { case here, beside, nowhere }

extension EditDraft {
    /// What follows the portal in a record's key.
    static func tail(scope: AccountScope, collectionId: String, dataLayerId: String, layerKey: String, globalId: String) -> String {
        "/\(scope.userId)/\(collectionId)/\(dataLayerId)/\(layerKey)/\(globalId)"
    }

    /// Two kept-edit rows hold the same text when only their edit ids differ: each edit screen gives its edit an id of its own.
    static func sameText(_ a: String, _ b: String) -> Bool {
        if a == b { return true }
        guard var x = decode(a), var y = decode(b) else { return false }
        x.editId = nil
        y.editId = nil
        return x.json == y.json
    }
}

extension FieldDatabase {
    /// Write a kept edit (`draft`) or remove it (nil), but only over a row that carries `mine`. A late clip changes a row's text
    /// and keeps its id; a version the Outbox switched in brings its own, and is left exactly as it is: the screen's version goes
    /// to the row that carries `mine` (the other address's row, found by `tail`), and with none, nothing is written. A row that
    /// cannot be read is never touched. Neither version is lost either way.
    static func placeEditDraft(_ db: Database, key: String, tail: String, mine: String, draft: EditDraft?, at now: String) throws -> DraftPlace {
        var own = draft
        own?.editId = mine
        func put(_ id: String) throws {
            if let own {
                try FormRecord(id: id, schemaJson: own.json, requiredEngineVersion: nil, cachedAt: now).save(db)
            } else {
                _ = try FormRecord.deleteOne(db, key: id)
            }
        }
        if let row = try FormRecord.fetchOne(db, key: key) {
            guard let kept = EditDraft.decode(row.schemaJson) else { return .nowhere }
            if kept.editId == mine { try put(key); return .here }
        } else {
            try put(key)
            return .here
        }
        let others = try FormRecord.fetchAll(db, sql: "SELECT * FROM form WHERE substr(id, 1, 10) = 'editdraft/' AND id != ?", arguments: [key])
        guard let beside = others.first(where: { $0.id.hasSuffix(tail) && EditDraft.decode($0.schemaJson)?.editId == mine }) else { return .nowhere }
        try put(beside.id)
        return .beside
    }

    func placeEditDraft(key: String, tail: String, mine: String, draft: EditDraft?, at now: String) async throws -> DraftPlace {
        try await queue.write { db in try Self.placeEditDraft(db, key: key, tail: tail, mine: mine, draft: draft, at: now) }
    }

    /// A kept edit from before ids were stored becomes the screen's own, with its text as it is. Does nothing when it has an id.
    func claimEditDraft(key: String, mine: String) async throws {
        try await queue.write { db in
            guard var row = try FormRecord.fetchOne(db, key: key), var kept = EditDraft.decode(row.schemaJson), kept.editId == nil else { return }
            kept.editId = mine
            row.schemaJson = kept.json
            try row.update(db)
        }
    }
}
