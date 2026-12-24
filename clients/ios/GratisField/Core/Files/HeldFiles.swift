// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The files a feature still holds on this phone for its form questions (photo, audio, file, signature): a record queued
/// but not yet sent keeps them here, and its stored answers do not name them. Reading a record back, or opening it for
/// an edit, folds them into the answers so they are not lost from view.
struct HeldFiles: Equatable {
    /// Question id to the ids of its files, oldest first.
    var ids: [String: [String]] = [:]
    /// File id to file name.
    var names: [String: String] = [:]

    var isEmpty: Bool { ids.isEmpty }
    var allIds: Set<String> { Set(ids.values.flatMap { $0 }) }

    /// `includeHeld` is for a draft or an open edit; a record that was submitted has only files released for sending.
    static func load(db: FieldDatabase, scope: AccountScope, collectionId: String, dataLayerId: String, layerKey: String,
                     globalId: String, includeHeld: Bool) async -> HeldFiles {
        let rows = (try? await db.blobs(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: globalId)) ?? []
        return from(rows.filter { scope.ownsBlob($0) }, includeHeld: includeHeld)
    }

    static func from(_ rows: [BlobRecord], includeHeld: Bool) -> HeldFiles {
        var out = HeldFiles()
        for b in rows {
            guard let key = b.fieldKey, !key.isEmpty, b.state != BlobStates.rejected else { continue }
            if b.state == BlobStates.held && !includeHeld { continue }
            out.ids[key, default: []].append(b.id)
            out.names[b.id] = b.fileName
        }
        return out
    }

    /// The answers with these files added to each question's list. The descriptors a question already holds stay first.
    /// A file of an entry of a repeating group is put into that entry (its key names the entry by id); one whose entry
    /// the answers no longer hold is left out.
    func merged(into answers: JSONObject) -> JSONObject {
        var out = answers
        for (key, ids) in ids {
            var path = key
            if EntryFiles.isEntryKey(key) {
                guard let at = EntryIds.pathFor(out, key) else { continue }
                path = at
            }
            var items: [JSONValue] = []
            if case .array(let all)? = ResponsePath.get(out, path) { items = all.filter { if case .object = $0 { return true } else { return false } } }
            items.append(contentsOf: ids.map { .string($0) })
            out = ResponsePath.set(out, path, .array(items))
        }
        return out
    }
}
