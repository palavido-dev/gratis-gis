// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// An edit that was not saved, kept on the phone so it can be offered again when the record's edit is reopened. One per
/// record and person, in the form table under its own key. It holds the record as the edit began (its answers and its
/// observation id), so a resumed edit is judged against that version: if the record changed meanwhile, the normal
/// conflict check says so.
struct EditDraft: Equatable {
    /// The answers as the person left them.
    var answers: JSONObject
    /// The record's answers as the edit began, the base for the diff.
    var original: JSONObject
    /// The record's `_observation_id` as the edit began.
    var base: String?
    /// The form's version when the edit began, so a form that changed since can be said.
    var schemaHash: String? = nil
    /// The stable id of each entry of each repeating group in `answers` (see `EntryIds`), kept beside the answers. Empty
    /// for an edit kept before ids were stored.
    var entryIds: [String: [String]] = [:]
    /// The family token of `entryIds` (see `EntryIds.newLineage`), or nil for an edit kept before it was stored.
    var entryLineage: String? = nil
    /// Whose version this is: a screen compares it with its own, so a late clip (which keeps it) is not a stranger and a version
    /// switched in from the Outbox (which brings its own) is. Nil for an edit kept before ids were stored.
    var editId: String? = nil

    /// What reading a record's kept edit came to.
    enum Read: Equatable {
        case none
        case readable(EditDraft)
        /// The row is there but cannot be read (or the database could not be asked). It and its files stay exactly as they are.
        case unreadable
    }

    static func key(scope: AccountScope, collectionId: String, dataLayerId: String, layerKey: String, globalId: String) -> String {
        "\(prefix(scope: scope, collectionId: collectionId))\(dataLayerId)/\(layerKey)/\(globalId)"
    }

    var json: String {
        JSONValue.object([
            "answers": .object(answers),
            "original": .object(original),
            "base": base.map { JSONValue.string($0) } ?? JSONValue.null,
            "schemaHash": schemaHash.map { JSONValue.string($0) } ?? JSONValue.null,
            "entryIds": EntryIds.toJSON(entryIds),
            "entryIdsLineage": entryLineage.map { JSONValue.string($0) } ?? JSONValue.null,
            "editId": editId.map { JSONValue.string($0) } ?? JSONValue.null,
        ]).jsonString
    }

    static func decode(_ text: String?) -> EditDraft? {
        guard let text, let v = JSONValue.parse(text), let answers = v["answers"]?.objectValue, let original = v["original"]?.objectValue else { return nil }
        return EditDraft(answers: answers, original: original, base: v["base"]?.stringValue, schemaHash: v["schemaHash"]?.stringValue,
                         entryIds: EntryIds.fromJSON(v["entryIds"]), entryLineage: EntryIds.lineage(v["entryIdsLineage"]),
                         editId: v["editId"]?.stringValue)
    }

    /// The kept edit under [key]: none, one that can be used, or a row that is there but cannot be read. A database that
    /// cannot be read is never "none", or the files held for the edit would be thrown away.
    static func read(db: FieldDatabase, key: String) async -> Read {
        do {
            guard let row = try await db.form(id: key) else { return .none }
            guard let draft = decode(row.schemaJson) else { return .unreadable }
            return .readable(draft)
        } catch {
            return .unreadable
        }
    }

    /// Where an unfinished edit of one person's records on one portal start, or of one collection of theirs.
    static func prefix(scope: AccountScope, collectionId: String? = nil) -> String {
        "editdraft/\(scope.portal)/\(scope.userId)/" + (collectionId.map { "\($0)/" } ?? "")
    }
}

/// Which kept edits an edit screen has open right now. While one is, the Outbox does not swap that record's two versions, because
/// the screen would save over whichever it finds.
enum OpenEdits {
    private static let lock = NSLock()
    private static var counts: [String: Int] = [:]

    static func markOpen(_ key: String) {
        lock.lock(); defer { lock.unlock() }
        counts[key, default: 0] += 1
    }

    static func markClosed(_ key: String) {
        lock.lock(); defer { lock.unlock() }
        guard let n = counts[key] else { return }
        if n <= 1 { counts[key] = nil } else { counts[key] = n - 1 }
    }

    static func keys() -> Set<String> {
        lock.lock(); defer { lock.unlock() }
        return Set(counts.keys)
    }
}
