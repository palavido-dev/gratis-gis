// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What taking a collection off the device would throw away, for the confirmation (Android `RemovalPreview`).
struct RemovalPreview: Equatable {
    /// Queued edits and photo deletes that have not reached the server. Lost with the collection.
    var unsentEdits = 0
    /// Drafts started on the collection.
    var drafts = 0
    /// Photos and files captured for it that are still on this device.
    var photos = 0
    /// Offline basemap packages and captured files, in bytes. The cached features are not counted.
    var bytes: Int64 = 0

    /// True when removing would lose work that exists nowhere else.
    var losesWork: Bool { unsentEdits > 0 || drafts > 0 || photos > 0 }
}

/// "Remove from device": take one collection's copy off the phone and free its space. The collection stays on the
/// server and can be downloaded again. Only this account's rows are touched. Mirrors Android `CollectionRemoval`.
struct CollectionRemoval {
    let db: FieldDatabase
    let blobs: BlobStore?
    let supportDir: URL
    /// Runs after the checks and before anything is deleted; the tests use it to start a send at that moment.
    var afterChecks: () async -> Void = {}

    func preview(scope: AccountScope, collectionId: String) async -> RemovalPreview {
        var out = RemovalPreview()
        let queued = ((try? await db.queuedRows(collectionId: collectionId)) ?? []).filter { Self.owns($0.ownerUserId, $0.portal, scope) }
        let deletes = ((try? await db.attachmentDeletes(collectionId: collectionId)) ?? []).filter { Self.owns($0.ownerUserId, $0.portal, scope) }
        out.unsentEdits = queued.count + deletes.count
        // An edit left unfinished on a record counts with the drafts: it is unsent work too.
        out.drafts = ((try? await db.drafts(collectionId: collectionId)) ?? []).filter { scope.ownsDraft($0) }.count
            + (await db.editDraftCount(prefix: EditDraft.prefix(scope: scope, collectionId: collectionId)))
        let files = ((try? await db.blobs(collectionId: collectionId)) ?? []).filter { Self.owns($0.ownerUserId, $0.portal, scope) }
        out.photos = files.count
        // A map another collection still uses stays on the phone, so it is not part of what removing would free.
        var seen = Set<String>()
        var packageBytes: Int64 = 0
        for pkg in (try? await db.packages(collectionId: collectionId)) ?? [] {
            let others = (try? await SharedPackages.otherUsers(db: db, of: pkg)) ?? []
            guard others.allSatisfy({ $0.collectionId == collectionId }), seen.insert(pkg.filePath).inserted else { continue }
            let size = (try? FileManager.default.attributesOfItem(atPath: pkg.fileURL(in: supportDir).path)[.size]) as? Int64
            packageBytes += size ?? 0
        }
        out.bytes = packageBytes + files.reduce(0) { $0 + $1.sizeBytes }
        return out
    }

    /// Returns false, and changes nothing, when a send is using one of the collection's rows or photos right now.
    func remove(scope: AccountScope, collectionId: String) async throws -> Bool {
        if let stored = try await db.collection(id: collectionId), !scope.ownsCollection(stored) { return true }
        let queued = try await db.queuedRows(collectionId: collectionId)
        if queued.contains(where: { $0.syncStatus == "syncing" && Self.owns($0.ownerUserId, $0.portal, scope) }) { return false }
        let files = try await db.blobs(collectionId: collectionId)
        if files.contains(where: { $0.state == BlobStates.uploading && Self.owns($0.ownerUserId, $0.portal, scope) }) { return false }
        let deletes = try await db.attachmentDeletes(collectionId: collectionId)
        if deletes.contains(where: { $0.state == BlobStates.uploading && Self.owns($0.ownerUserId, $0.portal, scope) }) { return false }

        await afterChecks()
        // The queued rows go first, all together or not at all. A pass that claimed one of them since the check above makes this
        // return false with nothing touched; deleting the photos first would let that record go out without them.
        let mine = queued.filter { Self.owns($0.ownerUserId, $0.portal, scope) }
        if !(try await db.discardUnsentRows(collectionId: collectionId, ids: mine.map(\.id))) { return false }
        // Then the files: if this stops half way the collection still shows as on the device, and a retry finishes.
        // A photo that a send claimed since the check stays, file and row: it is going to the portal. The removal then reports
        // that it did not finish, and a retry takes the rest once the send is over.
        var kept = false
        for file in files where Self.owns(file.ownerUserId, file.portal, scope) {
            let gone: Bool
            if let blobs { gone = await blobs.deleteUnlessSending(file.id) } else { gone = try await db.deleteBlobRowUnlessSending(id: file.id) }
            if !gone, try await db.blobs(collectionId: collectionId).contains(where: { $0.id == file.id }) { kept = true }
        }
        if kept { return false }
        for pkg in try await db.packages(collectionId: collectionId) {
            try await db.deletePackage(collectionId: collectionId, areaId: pkg.areaId)
            try await SharedPackages.releaseIfUnused(db: db, supportDir: supportDir, filePath: pkg.filePath)
        }
        // What never left the phone must not be listed as sent if the collection comes back today.
        try await db.deleteSubmissions(ids: mine.map { SubmissionRecord.idOf($0.collectionId, $0.dataLayerId, $0.layerKey, $0.globalId) })
        for d in try await db.drafts(collectionId: collectionId) where scope.ownsDraft(d) { try await db.deleteDraft(id: d.id) }
        // The unfinished edits of its records go with it, after the same confirmation (their held files went with the files above).
        try await db.deleteEditDrafts(prefix: EditDraft.prefix(scope: scope, collectionId: collectionId))
        for d in deletes where Self.owns(d.ownerUserId, d.portal, scope) { try await db.removeAttachmentDelete(id: d.id) }
        try await db.deleteCollection(id: collectionId)
        return true
    }

    private static func owns(_ owner: String?, _ portal: String?, _ scope: AccountScope) -> Bool {
        owner == scope.userId && portal == scope.portal
    }
}
