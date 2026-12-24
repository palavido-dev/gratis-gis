// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A write that names a file the phone no longer has is not sent without it: it fails with this reason, where the person
/// sees it. "Send without the missing file" takes those placeholders out of that write, and only that write.
/// Mirrors Android's `MissingFile`.
struct MissingFileError: LocalizedError {
    var errorDescription: String? { "A file for this record is \(MissingFile.marker)." }
}

enum MissingFile {
    static let marker = "missing on this phone"

    static func isMissing(_ failureJson: String?) -> Bool { failureJson?.contains(marker) ?? false }

    /// Take the placeholders whose file is not on this phone out of the row and put it back in line. False when nothing changed.
    static func sendWithout(db: FieldDatabase, row: QueueRecord, scope: AccountScope) async -> Bool {
        guard let current = try? await db.queuedRows(collectionId: row.collectionId).first(where: { $0.id == row.id }),
              current.syncStatus != "syncing", isMissing(current.failureJson),
              let text = current.propertiesJson, case .object(let props)? = JSONValue.parse(text) else { return false }
        var out = props
        for id in PendingFiles.all(.object(props)) {
            if let file = try? await db.blob(id: id), scope.ownsBlob(file) { continue }
            out = PendingFiles.remove(out, blobId: id)
        }
        guard out != props else { return false }
        var next = current
        next.propertiesJson = JSONValue.object(out).jsonString
        guard (try? await db.saveQueueRow(next)) != nil else { return false }
        return (try? await db.requeueRow(collectionId: current.collectionId, id: current.id)) ?? false
    }
}

/// The part of the entry-file sweep that needs no network, for right after the person discards a write.
enum EntryFileSweep {
    static func local(db: FieldDatabase, blobs: BlobStore?, collectionId: String, scope: AccountScope) async {
        let files = ((try? await db.blobs(collectionId: collectionId)) ?? []).filter { QueueDrain.isEntryFile($0) && scope.ownsBlob($0) }
        let queued = (try? await db.queuedRows(collectionId: collectionId)) ?? []
        for b in files {
            let named = queued.filter { $0.dataLayerId == b.dataLayerId && $0.layerKey == b.layerKey && $0.globalId == b.globalId }
                .reduce(into: Set<String>()) { acc, r in
                    if let t = r.propertiesJson, let v = JSONValue.parse(t) { acc.formUnion(PendingFiles.all(v)) }
                }
            if named.contains(b.id) || b.state == BlobStates.held || b.state == BlobStates.uploading { continue }
            if b.state == BlobStates.removed { await blobs?.delete(b.id); continue }
            if BlobStates.isStranded(state: b.state, failureJson: b.failureJson) || b.storageKey != nil { continue }
            let reason = QueueDrain.message(BlobStates.entryGone, ["error": "No write on this phone names this file any more."]).jsonString
            try? await db.settleBlob(id: b.id, state: BlobStates.failed, retryCount: b.retryCount, failureJson: reason, attemptAt: nil)
        }
    }
}
