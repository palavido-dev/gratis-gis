// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A layer's access check that has not finished. When the server's access fingerprint is not the one a layer was read under,
/// the change-only updates carry on as usual and the layer is read whole once more: the rows that read does not return have
/// left the person's reach and are removed, but only when the read is complete. This keeps where that read got to, so a
/// cut-off connection resumes at the next page instead of starting again, and the fingerprint the server gave BEFORE the read
/// began (stored when it completes, never one taken after it). Kept in the forms table, next to the pick sources' records.
struct AccessCheck: Codable, Equatable {
    /// The server's fingerprint before the read started.
    var fingerprint: String?
    /// The stamp the read writes on its rows; the rows it did not rewrite are the ones that go.
    var stamp: String
    /// The next page of the read, and the snapshot time it is pinned to. Nil before the first page.
    var cursor: String?
    var at: String?
    /// The layer's change cursor as of when the read started. The read shows the layer as of then, so when it completes the
    /// layer's cursor goes back to here and the next sync replays whatever changed since (a delete, an edit).
    var version: Int64?

    static let prefix = "accesscheck:"
    static func prefix(_ collectionId: String) -> String { prefix + collectionId + ":" }
    static func key(_ collectionId: String, _ dataLayerId: String, _ layerKey: String) -> String {
        prefix(collectionId) + dataLayerId + ":" + layerKey
    }

    static func load(db: FieldDatabase, collectionId: String, dataLayerId: String, layerKey: String) async -> AccessCheck? {
        guard let text = (try? await db.form(id: key(collectionId, dataLayerId, layerKey)))?.schemaJson, let data = text.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode(AccessCheck.self, from: data)
    }

    static func save(db: FieldDatabase, collectionId: String, dataLayerId: String, layerKey: String, check: AccessCheck, now: String) async throws {
        let text = (try? JSONEncoder().encode(check)).flatMap { String(data: $0, encoding: .utf8) } ?? "{}"
        try await db.upsert(FormRecord(id: key(collectionId, dataLayerId, layerKey), schemaJson: text, requiredEngineVersion: nil, cachedAt: now))
    }

    static func clear(db: FieldDatabase, collectionId: String, dataLayerId: String, layerKey: String) async throws {
        try await db.deleteForm(id: key(collectionId, dataLayerId, layerKey))
    }
}
