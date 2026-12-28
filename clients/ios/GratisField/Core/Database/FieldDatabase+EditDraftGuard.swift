// SPDX-License-Identifier: AGPL-3.0-or-later
import CryptoKit
import Foundation
import GRDB

/// Which stored rows an edit screen may write over: those it began from or wrote itself.
struct DraftGuard: Equatable {
    /// What follows the portal in a record's key (the same at every address of one person's edit of one record).
    var tail: String
    /// The fingerprints of the rows that are this screen's own.
    var known: Set<String>
}

/// Where a guarded write of a kept edit went, and the fingerprint of the row text it wrote (nil when it removed or wrote nothing).
struct DraftPlaced: Equatable {
    enum Where: Equatable { case here, beside, nowhere }
    var at: Where
    var made: String?
}

extension EditDraft {
    /// A short mark of a stored row's text, so a screen can tell the row it wrote from one put there by something else.
    static func fingerprint(_ rowText: String) -> String {
        SHA256.hash(data: Data(rowText.utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
    }

    /// What follows the portal in a record's key.
    static func tail(scope: AccountScope, collectionId: String, dataLayerId: String, layerKey: String, globalId: String) -> String {
        "/\(scope.userId)/\(collectionId)/\(dataLayerId)/\(layerKey)/\(globalId)"
    }
}

extension FieldDatabase {
    /// Write a kept edit (`text`) or remove it (nil), but only over a row that is the screen's own. When the Outbox has put the
    /// record's other version there, that row is left as it is and the screen's version goes to the row that holds its earlier
    /// text (the other address's row, found by `tail`); when there is none, nothing is written. A row that cannot be read is
    /// never touched. Neither version is lost either way.
    static func placeEditDraft(_ db: Database, key: String, tail: String, known: Set<String>, text: String?, at now: String) throws -> DraftPlaced {
        let row = try FormRecord.fetchOne(db, key: key)
        if let row, EditDraft.decode(row.schemaJson) == nil { return DraftPlaced(at: .nowhere, made: nil) }
        func put(_ id: String) throws {
            if let text {
                try FormRecord(id: id, schemaJson: text, requiredEngineVersion: nil, cachedAt: now).save(db)
            } else {
                _ = try FormRecord.deleteOne(db, key: id)
            }
        }
        if row == nil || known.contains(EditDraft.fingerprint(row!.schemaJson)) {
            try put(key)
            return DraftPlaced(at: .here, made: text.map(EditDraft.fingerprint))
        }
        let others = try FormRecord.fetchAll(db, sql: "SELECT * FROM form WHERE substr(id, 1, 10) = 'editdraft/' AND id != ?", arguments: [key])
        guard let beside = others.first(where: { $0.id.hasSuffix(tail) && known.contains(EditDraft.fingerprint($0.schemaJson)) }) else {
            return DraftPlaced(at: .nowhere, made: nil)
        }
        try put(beside.id)
        return DraftPlaced(at: .beside, made: text.map(EditDraft.fingerprint))
    }

    func placeEditDraft(key: String, tail: String, known: Set<String>, text: String?, at now: String) async throws -> DraftPlaced {
        try await queue.write { db in try Self.placeEditDraft(db, key: key, tail: tail, known: known, text: text, at: now) }
    }
}
