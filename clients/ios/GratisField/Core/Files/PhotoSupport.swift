// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import UIKit

struct UnreadablePhotoError: Error, LocalizedError {
    var errorDescription: String? { String(localized: "form_photo_unreadable") }
}

struct FileTooLargeError: Error, LocalizedError {
    let limitBytes: Int64
    var errorDescription: String? {
        let text = limitBytes >= 1024 * 1024 ? String(format: "%g MB", (Double(limitBytes) / 1_048_576 * 10).rounded() / 10) : "\((limitBytes + 1023) / 1024) KB"
        return String(format: String(localized: "form_file_too_large"), text)
    }
}

/// The files of one open form: where a photo for a question is made, kept, shown and removed. A photo is held
/// (never sent) until the form is submitted; the answer to its question is the list of blob ids.
final class PhotoSupport {
    let store: BlobStore
    private let db: FieldDatabase
    private let scope: AccountScope
    private let collectionId: String
    private let dataLayerId: String
    private let layerKey: String
    let featureId: String

    init(store: BlobStore, db: FieldDatabase, scope: AccountScope, collectionId: String, dataLayerId: String, layerKey: String, featureId: String) {
        self.store = store
        self.db = db
        self.scope = scope
        self.collectionId = collectionId
        self.dataLayerId = dataLayerId
        self.layerKey = layerKey
        self.featureId = featureId
    }

    /// Shrink, straighten and keep a picture for `questionKey`. Throws `UnreadablePhotoError` for bytes that are not
    /// an image. The new row is held.
    func add(questionKey: String, image: Data) async throws -> (record: BlobRecord, facts: BlobFacts) {
        guard let jpeg = await Task.detached(priority: .userInitiated, operation: { PhotoProcessing.jpeg(from: image) }).value else {
            throw UnreadablePhotoError()
        }
        let id = UUID().uuidString
        let now = QueueDrain.stamp(Date())
        let name = "photo-\(String(id.prefix(8))).jpg"
        let row = BlobRecord(id: id, collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: featureId,
                             fieldKey: questionKey, fileName: name, mimeType: "image/jpeg", sizeBytes: Int64(jpeg.count), capturedAt: now,
                             ownerUserId: scope.userId, portal: scope.portal, state: BlobStates.held)
        let saved = try await store.save(row, data: jpeg)
        return (saved, BlobFacts(fileName: saved.fileName, mimeType: saved.mimeType, sizeBytes: saved.sizeBytes))
    }

    /// The most a file may weigh, whatever the question says: the portal's own cap (Android `MAX_ATTACHMENT_BYTES`).
    static let maxFileBytes: Int64 = 25 * 1024 * 1024

    /// The cap for one file: the question's own, never above the portal's.
    static func fileLimit(_ limit: Int64?) -> Int64 { min(limit.flatMap { $0 > 0 ? $0 : nil } ?? maxFileBytes, maxFileBytes) }

    /// Keep bytes as they are for a signature, audio or file question. Held until the form is submitted.
    func addFile(questionKey: String, data: Data, fileName: String, mimeType: String, limit: Int64? = nil) async throws -> (record: BlobRecord, facts: BlobFacts) {
        let cap = Self.fileLimit(limit)
        if Int64(data.count) > cap { throw FileTooLargeError(limitBytes: cap) }
        let id = UUID().uuidString
        let row = BlobRecord(id: id, collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: featureId,
                             fieldKey: questionKey, fileName: fileName, mimeType: mimeType, sizeBytes: Int64(data.count),
                             capturedAt: QueueDrain.stamp(Date()), ownerUserId: scope.userId, portal: scope.portal, state: BlobStates.held)
        let saved = try await store.save(row, data: data)
        return (saved, BlobFacts(fileName: saved.fileName, mimeType: saved.mimeType, sizeBytes: saved.sizeBytes))
    }

    func remove(_ id: String) async { await store.delete(id) }

    /// What the device knows about these files, for the engine's size and type checks.
    func facts(_ ids: [String]) async -> [String: BlobFacts] {
        var out: [String: BlobFacts] = [:]
        for id in ids {
            if let b = try? await db.blob(id: id) { out[id] = BlobFacts(fileName: b.fileName, mimeType: b.mimeType, sizeBytes: b.sizeBytes) }
        }
        return out
    }

    func thumbnail(_ id: String) async -> UIImage? {
        let url = store.url(id)
        let cg = await Task.detached(priority: .utility, operation: { PhotoProcessing.downsample(url: url, maxEdge: PhotoProcessing.thumbnailEdge) }).value
        return cg.map { UIImage(cgImage: $0) }
    }

    /// Throw away every file held for this feature (the feature was discarded).
    func deleteAll() async {
        for b in (try? await db.blobs(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: featureId)) ?? [] {
            await store.delete(b.id)
        }
    }

    /// At submit: files for a question the engine pruned (it was hidden) are not part of the record.
    func deleteQuestionFiles(notIn kept: Set<String>) async {
        for b in (try? await db.blobs(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: featureId)) ?? []
        where b.fieldKey != nil && !kept.contains(b.id) {
            await store.delete(b.id)
        }
    }
}
