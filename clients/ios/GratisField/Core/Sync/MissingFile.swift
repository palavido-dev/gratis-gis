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
            // A file that cannot be read about is not a missing one: nothing is taken out then.
            let found: BlobRecord?
            do { found = try await db.blob(id: id) } catch { return false }
            if let file = found, scope.ownsBlob(file) { continue }
            out = PendingFiles.remove(out, blobId: id)
        }
        guard out != props else { return false }
        var next = current
        next.propertiesJson = JSONValue.object(out).jsonString
        guard (try? await db.saveQueueRow(next)) != nil else { return false }
        return (try? await db.requeueRow(collectionId: current.collectionId, id: current.id)) ?? false
    }
}

extension MissingFile {
    /// The questions whose file [sendWithout] would leave out, by their names, for the question asked first.
    static func lostQuestions(db: FieldDatabase, row: QueueRecord, scope: AccountScope) async -> [String] {
        guard let text = row.propertiesJson, case .object(let props)? = JSONValue.parse(text) else { return [] }
        var gone = Set<String>()
        for id in PendingFiles.all(.object(props)) {
            if let file = try? await db.blob(id: id), scope.ownsBlob(file) { continue }
            gone.insert(id)
        }
        func walk(_ o: JSONObject, _ out: inout [String]) {
            for key in o.keys.sorted() {
                guard let v = o[key], !PendingFiles.all(v).isDisjoint(with: gone) else { continue }
                if case .array(let items) = v, items.contains(where: { if case .object(let e) = $0 { return PendingFiles.idOf($0) == nil && !e.isEmpty } else { return false } }) {
                    for item in items { if case .object(let e) = item { walk(e, &out) } }
                } else if !key.hasPrefix("_"), !out.contains(key) { out.append(key) }
            }
        }
        var out: [String] = []
        walk(props, &out)
        let labels = await questionLabels(db: db, row: row)
        return out.map { labels[$0] ?? $0 }
    }

    /// The form's own words for each question, by the key its answer is stored under; empty when the layer has no saved form.
    private static func questionLabels(db: FieldDatabase, row: QueueRecord) async -> [String: String] {
        guard let layer = ((try? await db.layers(collectionId: row.collectionId)) ?? []).first(where: { $0.dataLayerId == row.dataLayerId && $0.layerKey == row.layerKey }),
              let formId = layer.boundFormItemId,
              let form = try? await db.form(id: formId),
              case .object(let schema)? = JSONValue.parse(form.schemaJson) else { return [:] }
        var out: [String: String] = [:]
        func text(_ o: JSONObject, _ k: String) -> String? { if case .string(let s)? = o[k] { return s } else { return nil } }
        func visit(_ el: JSONValue?) {
            guard case .array(let items)? = el else { return }
            for item in items {
                guard case .object(let q) = item else { continue }
                var key = text(q, "id")
                if case .object(let bind)? = q["bindTo"], let column = text(bind, "column") { key = column }
                if let key, let label = text(q, "label"), !label.isEmpty, out[key] == nil { out[key] = label }
                visit(q["children"])
            }
        }
        visit(schema["questions"])
        return out
    }
}

/// The part of the entry-file sweep that needs no network, for right after the person discards a write.
enum EntryFileSweep {
    static func local(db: FieldDatabase, blobs: BlobStore?, collectionId: String, scope: AccountScope) async {
        guard let all = try? await db.blobs(collectionId: collectionId), let queued = try? await db.queuedRows(collectionId: collectionId) else { return }
        let files = all.filter { QueueDrain.isEntryFile($0) && scope.ownsBlob($0) }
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
