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
    /// Which items would be lost (see `FieldDatabase.unsentIds`); the recount under the lock compares these, not the totals.
    var ids: Set<String> = []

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
    /// The pictures the collection's forms showed; they go with it unless another downloaded collection lists them.
    var pictures: PictureKeeper? = nil

    func preview(scope: AccountScope, collectionId: String) async -> RemovalPreview {
        var out = RemovalPreview()
        let queued = ((try? await db.queuedRows(collectionId: collectionId)) ?? []).filter { Self.owns($0.ownerUserId, $0.portal, scope) }
        let deletes = ((try? await db.attachmentDeletes(collectionId: collectionId)) ?? []).filter { Self.owns($0.ownerUserId, $0.portal, scope) }
        out.unsentEdits = queued.count + deletes.count
        // An edit left unfinished on a record counts with the drafts: it is unsent work too.
        out.drafts = ((try? await db.drafts(collectionId: collectionId)) ?? []).filter { scope.ownsDraft($0) }.count
            + (await db.editDraftCount(prefix: EditDraft.prefix(scope: scope, collectionId: collectionId)))
        let files = ((try? await db.blobs(collectionId: collectionId)) ?? []).filter { Self.owns($0.ownerUserId, $0.portal, scope) }
        // A video recording not yet delivered is a file waiting here too.
        let recordings = VideoPending.recordings(scope: scope, collectionId: collectionId)
        out.photos = files.count + recordings.count
        // A map another collection still uses stays on the phone, so it is not part of what removing would free.
        var seen = Set<String>()
        var packageBytes: Int64 = 0
        for pkg in (try? await db.packages(collectionId: collectionId)) ?? [] {
            let others = (try? await SharedPackages.otherUsers(db: db, of: pkg)) ?? []
            guard others.allSatisfy({ $0.collectionId == collectionId }), seen.insert(pkg.filePath).inserted else { continue }
            let size = (try? FileManager.default.attributesOfItem(atPath: pkg.fileURL(in: supportDir).path)[.size]) as? Int64
            packageBytes += size ?? 0
        }
        out.bytes = packageBytes + files.reduce(0) { $0 + $1.sizeBytes } + recordings.reduce(0, +)
        out.ids = (try? await db.unsentIds(scope: scope, collectionId: collectionId, editDraftPrefix: EditDraft.prefix(scope: scope, collectionId: collectionId))) ?? []
        return out
    }

    /// What a removal did.
    enum Result: Equatable {
        /// The copy and what was on it is gone (or was never this account's).
        case removed
        /// A send is using one of the collection's rows or photos right now: nothing was touched.
        case sending
        /// More unsent work exists than the person confirmed losing: nothing was touched, so they can be asked again.
        case moreToLose
    }

    /// Returns false, and changes nothing, when a send is using one of the collection's rows or photos right now.
    func remove(scope: AccountScope, collectionId: String) async throws -> Bool {
        try await removeConfirmed(scope: scope, collectionId: collectionId, confirmed: nil) == .removed
    }

    /// The caller holds the collection's lock (see `CollectionLocks`), so a download that was writing has finished. That wait
    /// can be long, so when `confirmed` is the preview the person agreed to, unsent work is counted again here: more than
    /// they agreed to lose deletes nothing and returns `.moreToLose`. Kept edits are part of the `drafts` count.
    func removeConfirmed(scope: AccountScope, collectionId: String, confirmed: RemovalPreview?) async throws -> Result {
        if let stored = try await db.collection(id: collectionId), !scope.ownsCollection(stored) { return .removed }
        let queued = try await db.queuedRows(collectionId: collectionId)
        if queued.contains(where: { $0.syncStatus == "syncing" && Self.owns($0.ownerUserId, $0.portal, scope) }) { return .sending }
        let files = try await db.blobs(collectionId: collectionId)
        if files.contains(where: { $0.state == BlobStates.uploading && Self.owns($0.ownerUserId, $0.portal, scope) }) { return .sending }
        let deletes = try await db.attachmentDeletes(collectionId: collectionId)
        if deletes.contains(where: { $0.state == BlobStates.uploading && Self.owns($0.ownerUserId, $0.portal, scope) }) { return .sending }

        await afterChecks()
        // The recount and the delete of the person's own work are one write, so a save lands before it (and is counted) or after
        // it (and is kept). The photo files go only once their rows are gone for good.
        let discard = try await db.discardUnsentWork(scope: scope, collectionId: collectionId, confirmedIds: confirmed?.ids,
                                                     editDraftPrefix: EditDraft.prefix(scope: scope, collectionId: collectionId))
        switch discard {
        case .moreToLose: return .moreToLose
        case .sending: return .sending
        case .discarded(let blobIds):
            if let blobs { for id in blobIds { try? FileManager.default.removeItem(at: blobs.url(id)) } }
            // A video recording not yet delivered is unsent work of this collection too.
            VideoPending.discardRecordings(scope: scope, collectionId: collectionId)
        }
        for pkg in try await db.packages(collectionId: collectionId) {
            try await db.deletePackage(collectionId: collectionId, areaId: pkg.areaId)
            try await SharedPackages.releaseIfUnused(db: db, supportDir: supportDir, filePath: pkg.filePath)
        }
        let pickLists = await PickListRefs.namedBy(collectionId: collectionId, db: db)
        try await db.deleteCollection(id: collectionId)
        // Its pictures, after the rows: a failure leaves a picture behind, which the next sign-out or a later download clears.
        await pictures?.forget(collectionId: collectionId, accountKey: PictureAccount.key(userId: scope.userId, portal: scope.portal))
        // The person's own pick lists that only this collection named go with it. A failure leaves a list behind, which does no harm.
        await PickListRefs.dropUnused(db: db, scope: scope, only: pickLists)
        return .removed
    }

    private static func owns(_ owner: String?, _ portal: String?, _ scope: AccountScope) -> Bool {
        owner == scope.userId && portal == scope.portal
    }
}
