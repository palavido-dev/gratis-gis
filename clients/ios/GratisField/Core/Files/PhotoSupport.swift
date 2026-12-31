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

    /// Where a picture came from. A camera shot carries the live fix and the time it was taken; a library pick keeps
    /// whatever time and position it already has, and is never copied back to the gallery.
    enum Source {
        case camera(fix: GpsFix?, takenAt: Date)
        case library
    }

    /// What the device offers a photo: the live fix, the receiver, and the gallery copy switch. Set by the app.
    struct Environment {
        var liveFix: @MainActor () -> GpsFix? = { nil }
        var hold: @MainActor () -> LocationHold? = { nil }
        var copyToGallery: @MainActor () -> Bool = { false }
        /// Who is signed in now, so a clip of someone who has signed out is left with that account.
        var currentScope: () async -> AccountScope? = { nil }
        /// Tells the person something, when the form it belongs to has gone.
        var notify: @MainActor (String) -> Void = { _ in }
    }

    /// Whether the form these files belong to is still open. Set by the form's model.
    var formIsOpen: @MainActor () -> Bool = { true }

    var environment = Environment()

    /// The fix a picture may carry: a live one (10 s) from a precise grant. A coarse fix can be kilometres off, and
    /// the app does not capture from one anywhere else either.
    static func usableFix(_ fix: GpsFix?, permission: LocationPermission, nowElapsedMs: Int64 = GpsFix.nowElapsedMs()) -> GpsFix? {
        guard permission == .granted, let fix, fix.ageMs(nowElapsedMs) <= CaptureModel.staleAfterMs else { return nil }
        return fix
    }

    /// The key a layer's own attachments (no form question) are added under; their row has no `fieldKey`.
    static let attachmentsKey = "_attachments"

    /// Shrink, straighten and keep a picture for `questionKey`, with its time and position in EXIF. Throws
    /// `UnreadablePhotoError` for bytes that are not an image. The new row is held. A camera shot is also copied to
    /// the gallery when the person turned that on, after the app's own copy is safe; a failure of the copy never
    /// loses the photo.
    func add(questionKey: String, image: Data, source: Source = .library, stamp: Bool = false) async throws -> (record: BlobRecord, facts: BlobFacts) {
        let meta: PhotoMetadata
        let lines: [String]
        var takenAt = Date()
        var copyFix: GpsFix?
        switch source {
        case .camera(let fix, let at):
            meta = PhotoMetadata(lat: fix?.lat, lon: fix?.lon, takenAt: at)
            lines = stamp ? PhotoStamp.lines(capturedAt: at, fix: fix) : []
            takenAt = at
            copyFix = fix
        case .library:
            var own = PhotoProcessing.metadata(in: image)
            // A pick with no time of its own gets the import time, as on Android.
            if own.takenAt == nil { own.takenAt = takenAt }
            meta = own
            lines = []
            takenAt = own.takenAt ?? takenAt
        }
        guard let jpeg = await Task.detached(priority: .userInitiated, operation: { PhotoProcessing.jpeg(from: image, metadata: meta, stampLines: lines) }).value else {
            throw UnreadablePhotoError()
        }
        let id = UUID().uuidString
        let now = QueueDrain.stamp(Date())
        let name = PhotoStamp.fileName(at: takenAt, id: id)
        let row = BlobRecord(id: id, collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: featureId,
                             fieldKey: questionKey == Self.attachmentsKey ? nil : questionKey, fileName: name, mimeType: "image/jpeg", sizeBytes: Int64(jpeg.count), capturedAt: now,
                             ownerUserId: scope.userId, portal: scope.portal, state: BlobStates.held)
        let saved = try await store.save(row, data: jpeg)
        if case .camera = source, await environment.copyToGallery() {
            // Off to the side: the copy never holds the shutter, and its failure loses nothing.
            Task.detached(priority: .utility) { [jpeg, takenAt, copyFix] in await GalleryCopy.save(jpeg, takenAt: takenAt, fix: copyFix) }
        }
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

    /// Keep a file already on disk (a recorded video), moved into the store and never read into memory.
    func addFile(questionKey: String, movingFile url: URL, fileName: String, mimeType: String, limit: Int64? = nil,
                 id fixedId: String? = nil) async throws -> (record: BlobRecord, facts: BlobFacts) {
        let cap = Self.fileLimit(limit)
        let length = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.int64Value ?? 0
        if length > cap {
            try? FileManager.default.removeItem(at: url)
            throw FileTooLargeError(limitBytes: cap)
        }
        let id = fixedId ?? UUID().uuidString
        let row = BlobRecord(id: id, collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: featureId,
                             fieldKey: questionKey, fileName: fileName, mimeType: mimeType, sizeBytes: length,
                             capturedAt: QueueDrain.stamp(Date()), ownerUserId: scope.userId, portal: scope.portal, state: BlobStates.held)
        do {
            let saved = try await store.save(row, movingFrom: url)
            return (saved, BlobFacts(fileName: saved.fileName, mimeType: saved.mimeType, sizeBytes: saved.sizeBytes))
        } catch {
            try? FileManager.default.removeItem(at: url)
            throw error
        }
    }

    /// What a video recording for this form is made for, kept beside the file (see `VideoPending.Sidecar`).
    func videoSidecar(questionKey: String, path: String, entryKeys: [String: String], lineage: String?, maxBytes: Int64?) -> VideoPending.Sidecar {
        VideoPending.Sidecar(blobId: UUID().uuidString, questionKey: questionKey, path: path, entryKeys: entryKeys, lineage: lineage, started: Date(), maxBytes: maxBytes,
                             userId: scope.userId, portal: scope.portal, collectionId: collectionId, dataLayerId: dataLayerId,
                             layerKey: layerKey, featureId: featureId)
    }

    /// The key of this form's record in `OpenRecords`.
    var recordKey: String { OpenRecords.key(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: featureId) }

    /// A recording that finished after its form was left: into the same record's form if it was reopened meanwhile (waiting
    /// for that form to finish loading), otherwise into its stored draft or kept edit. With nowhere to put it the clip is
    /// removed, and the person is told. A clip is removed ONLY when its record is known to have nowhere to put it: after an
    /// error, or after a sign-out, the file stays (with its account) and the person is told. Returns whether it was added.
    @MainActor
    func addLateClip(_ blobId: String, facts: BlobFacts?, path: String, entryKeys: [String: String] = [:],
                      lineage: String? = nil, notAdded: String? = nil) async -> Bool {
        // What the person is told when the clip could not be put in its record: the voice message unless the caller names its own.
        let notAdded = notAdded ?? String(localized: "audio_not_added")
        var waits = 0
        while let model = OpenRecords.shared.model(for: recordKey), !model.isClosed {
            if model.isOpen {
                switch await model.takeLateClipWhenReady(path: path, blobId: blobId, facts: facts, entryKeys: entryKeys, lineage: lineage) {
                case .taken: return true
                case .closed: continue
                case .refused:
                    // The reopened form is in another state (another entry now): not the stored draft behind it either.
                    await removeFiles([blobId])
                    environment.notify(notAdded)
                    return false
                case .notReady:
                    // A form that never loaded says nothing about the clip: the file stays, and the person is told.
                    environment.notify(notAdded)
                    return false
                }
            }
            // A form that is closing finishes its last write first, so that write cannot undo this one. When the wait runs
            // out nothing is written under it and nothing is deleted.
            if waits >= 300 {
                environment.notify(notAdded)
                return false
            }
            try? await Task.sleep(nanoseconds: 50_000_000)
            waits += 1
        }
        // Signed out, or someone else signed in: the clip stays with its account.
        let current = await environment.currentScope()
        if current == scope {
            switch try? await db.addClipToStored(scope: scope, collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey,
                                                 globalId: featureId, path: path, entryKeys: entryKeys, lineage: lineage, blobId: blobId) {
            case .added?: return true
            case .nowhere?: await removeFiles([blobId])
            case .keep?, nil: break
            }
        }
        environment.notify(notAdded)
        return false
    }

    /// Not while the drain is sending it: a file mid-upload is left to the send.
    func remove(_ id: String) async { await removeFiles([id]) }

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

    /// Throw away every file still held for an edit that was never saved: the record's own photos and the photo
    /// questions' files. Files already released for sending are not touched.
    func deleteHeld() async {
        for b in (try? await db.blobs(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: featureId)) ?? []
        where b.state == BlobStates.held && scope.ownsBlob(b) {
            await store.delete(b.id)
        }
    }

    /// At an edit's submit: files held for a question the engine pruned (it was hidden) are not part of the record.
    /// Files already queued for an earlier edit are left alone.
    func deleteHeldQuestionFiles(notIn kept: Set<String>) async {
        for b in (try? await db.blobs(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: featureId)) ?? []
        where b.fieldKey != nil && b.state == BlobStates.held && scope.ownsBlob(b) && !kept.contains(b.id) {
            await store.delete(b.id)
        }
    }

    /// The person took these files off the form, or took out the entry that held them. A file of an entry that was taken in
    /// this edit (held) is theirs alone and goes at once. Any other file may still be named by an unsent write, so it is left
    /// for the sweep, which deletes it once no write names it. A held file a drain is sending right now is marked removed,
    /// which no drain sends again and the sweep deletes. A question's own file is deleted as before.
    func removeFiles(_ ids: [String]) async {
        for id in ids {
            guard let row = try? await db.blob(id: id), scope.ownsBlob(row) else { continue }
            if (row.fieldKey ?? "").contains("[") {
                guard row.state == BlobStates.held else { continue }
                if await !store.deleteUnlessSending(id) { try? await db.setBlobState(id: id, state: BlobStates.removed) }
            } else {
                _ = await store.deleteUnlessSending(id)
            }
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
