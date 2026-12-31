// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class CollectionRemovalTests: XCTestCase {
    private let scope = AccountScope(userId: "u", portal: "p")

    private func row() -> QueueRecord {
        QueueRecord(id: "q1", collectionId: "c", op: "insert", dataLayerId: "dl", layerKey: "points", globalId: "g1",
                    geometryJson: nil, propertiesJson: "{}", queuedAt: "2026-12-21T10:00:00Z", schemaHash: "h",
                    syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: "u",
                    baseObservationId: nil, conflictCurrentJson: nil, portal: "p", mayHaveReachedServer: false, label: nil)
    }

    private func photo() -> BlobRecord {
        BlobRecord(id: "b1", collectionId: "c", dataLayerId: "dl", layerKey: "points", globalId: "g1", fieldKey: nil, fileName: "a.jpg",
                   mimeType: "image/jpeg", sizeBytes: 10, capturedAt: "2026-12-21T10:00:00Z", ownerUserId: "u", portal: "p")
    }

    /// A pass that claims the record after the "nothing is sending" check must leave the photos alone: the record still goes out.
    func testASendThatStartsAfterTheCheckKeepsThePhotosAndTheRow() async throws {
        let db = try FieldDatabase()
        try await db.enqueueInsert(row(), deletingDraft: "none")
        try await db.saveBlob(photo())
        var removal = CollectionRemoval(db: db, blobs: nil, supportDir: FileManager.default.temporaryDirectory)
        removal.afterChecks = {
            _ = try? await db.claimQueueRow(collectionId: "c", id: "q1", expectedStatus: "pending", expectedAttemptAt: nil, attemptAt: "2026-12-21T10:01:00Z")
        }
        let removed = try await removal.remove(scope: scope, collectionId: "c")
        XCTAssertFalse(removed)
        let blobs = try await db.blobs(collectionId: "c")
        let rows = try await db.queuedRows(collectionId: "c")
        XCTAssertEqual(blobs.map(\.id), ["b1"])
        XCTAssertEqual(rows.map(\.id), ["q1"])
    }

    /// A photo upload that claims the file after the checks keeps it: the removal says it is not finished and the file stays.
    func testAPhotoClaimedAfterTheChecksIsKept() async throws {
        let db = try FieldDatabase()
        try await db.saveBlob(photo())
        var removal = CollectionRemoval(db: db, blobs: nil, supportDir: FileManager.default.temporaryDirectory)
        removal.afterChecks = {
            _ = try? await db.claimBlob(id: "b1", expectedState: BlobStates.held, expectedAttemptAt: nil, attemptAt: "2026-12-21T10:01:00Z")
        }
        let removed = try await removal.remove(scope: scope, collectionId: "c")
        XCTAssertFalse(removed)
        let blobs = try await db.blobs(collectionId: "c")
        XCTAssertEqual(blobs.map(\.id), ["b1"])
        XCTAssertEqual(blobs.first?.state, BlobStates.uploading)
    }

    func testRemovalTakesRowsAndPhotosTogether() async throws {
        let db = try FieldDatabase()
        try await db.enqueueInsert(row(), deletingDraft: "none")
        try await db.saveBlob(photo())
        let removal = CollectionRemoval(db: db, blobs: nil, supportDir: FileManager.default.temporaryDirectory)
        let removed = try await removal.remove(scope: scope, collectionId: "c")
        XCTAssertTrue(removed)
        let blobs = try await db.blobs(collectionId: "c")
        let rows = try await db.queuedRows(collectionId: "c")
        XCTAssertTrue(blobs.isEmpty)
        XCTAssertTrue(rows.isEmpty)
    }

    private func draft() -> DraftRecord {
        DraftRecord(id: "d1", collectionId: "c", formId: "f", layerKey: "points", dataLayerId: "dl", responseJson: "{}",
                    updatedAt: "2026-12-25T10:05:00Z", ownerUserId: "u", portal: "p", geometryJson: nil, gpsFixJson: nil)
    }

    private func collection() -> CollectionRecord {
        CollectionRecord(id: "c", title: "c", mapId: "m", dataJson: "{}", downloadedAt: "2026-12-25T10:00:00Z", ownerUserId: "u", portal: "p")
    }

    /// A draft saved while the removal waited for a download was not in what the person agreed to lose.
    func testADraftSavedDuringTheWaitIsNotDeletedWithoutAsking() async throws {
        let db = try FieldDatabase()
        try await db.upsert(collection())
        let removal = CollectionRemoval(db: db, blobs: nil, supportDir: FileManager.default.temporaryDirectory)
        let confirmed = await removal.preview(scope: scope, collectionId: "c")
        XCTAssertFalse(confirmed.losesWork)
        try await db.saveDraft(draft())
        let result = try await removal.removeConfirmed(scope: scope, collectionId: "c", confirmed: confirmed)
        XCTAssertEqual(result, .moreToLose)
        let stored = try await db.collection(id: "c")
        let drafts = try await db.drafts(collectionId: "c")
        XCTAssertNotNil(stored)
        XCTAssertEqual(drafts.map(\.id), ["d1"])
    }

    /// The sign-out clear waits for a running download of the collection, like the removal does.
    func testTheSignOutClearWaitsForARunningDownload() async throws {
        let db = try FieldDatabase()
        try await db.upsert(collection())
        try await db.enqueueInsert(row(), deletingDraft: "none")
        try await db.insertFeatures([FeatureRecord(collectionId: "c", dataLayerId: "dl", layerKey: "points", globalId: "g1",
                                                   featureJson: "{}", cachedAt: "2026-12-25T10:00:00Z")])
        let locks = CollectionLocks()
        let running = expectation(description: "download holds the lock")
        let release = AsyncStream<Void>.makeStream()
        let download = Task { try await locks.withLock("c") { running.fulfill(); for await _ in release.stream { break } } }
        await fulfillment(of: [running], timeout: 5)

        let clear = RevokeClear(db: db, blobs: nil, supportDir: FileManager.default.temporaryDirectory, locks: locks)
        let held = Task { try await clear.clearSynced(scope: scope, portalHost: "p.example", clearUnsent: false, now: Date()) }
        try await Task.sleep(nanoseconds: 500_000_000)
        let whileHeld = try await db.features(collectionId: "c", dataLayerId: "dl", layerKey: "points")
        XCTAssertEqual(whileHeld.count, 1, "the records stay while the download holds the lock")

        release.continuation.yield()
        _ = try await download.value
        let found = try await held.value
        let after = try await db.features(collectionId: "c", dataLayerId: "dl", layerKey: "points")
        XCTAssertEqual(found?.edits, 1)
        XCTAssertTrue(after.isEmpty)
        let stored = try await db.collection(id: "c")
        XCTAssertNotNil(stored)
    }

    /// One draft is sent and another saved: the count is the same, the item is not, so the person is asked again.
    func testADifferentDraftWithTheSameCountIsAskedAbout() async throws {
        let db = try FieldDatabase()
        try await db.upsert(collection())
        try await db.saveDraft(draft())
        let removal = CollectionRemoval(db: db, blobs: nil, supportDir: FileManager.default.temporaryDirectory)
        let confirmed = await removal.preview(scope: scope, collectionId: "c")
        XCTAssertEqual(confirmed.drafts, 1)
        try await db.deleteDraft(id: "d1")
        var other = draft(); other.id = "d2"
        try await db.saveDraft(other)
        let result = try await removal.removeConfirmed(scope: scope, collectionId: "c", confirmed: confirmed)
        XCTAssertEqual(result, .moreToLose)
        let drafts = try await db.drafts(collectionId: "c")
        XCTAssertEqual(drafts.map(\.id), ["d2"])
    }

    /// A draft saved between the checks and the delete is kept, and the person is asked again.
    func testADraftSavedBetweenTheChecksAndTheDeleteIsKept() async throws {
        let db = try FieldDatabase()
        try await db.upsert(collection())
        var removal = CollectionRemoval(db: db, blobs: nil, supportDir: FileManager.default.temporaryDirectory)
        let confirmed = await removal.preview(scope: scope, collectionId: "c")
        let saved = draft()
        removal.afterChecks = { try? await db.saveDraft(saved) }
        let result = try await removal.removeConfirmed(scope: scope, collectionId: "c", confirmed: confirmed)
        XCTAssertEqual(result, .moreToLose)
        let stored = try await db.collection(id: "c")
        let drafts = try await db.drafts(collectionId: "c")
        XCTAssertNotNil(stored)
        XCTAssertEqual(drafts.map(\.id), ["d1"])
    }

    /// A form that was open on the collection saves after the removal committed: the draft is kept, not deleted behind it.
    func testWorkSavedJustAfterTheRemovalIsStillThere() async throws {
        let db = try FieldDatabase()
        try await db.upsert(collection())
        let removal = CollectionRemoval(db: db, blobs: nil, supportDir: FileManager.default.temporaryDirectory)
        let confirmed = await removal.preview(scope: scope, collectionId: "c")
        let result = try await removal.removeConfirmed(scope: scope, collectionId: "c", confirmed: confirmed)
        XCTAssertEqual(result, .removed)
        try await db.saveDraft(draft())
        let drafts = try await db.drafts(collectionId: "c")
        XCTAssertEqual(drafts.map(\.id), ["d1"])
    }

    /// A second edit of a queued record is folded into its row: same id, same queued time, new content.
    func testAQueuedRecordEditedAgainDuringTheWaitIsAskedAbout() async throws {
        let db = try FieldDatabase()
        try await db.upsert(collection())
        try await db.enqueueInsert(row(), deletingDraft: "none")
        let removal = CollectionRemoval(db: db, blobs: nil, supportDir: FileManager.default.temporaryDirectory)
        let confirmed = await removal.preview(scope: scope, collectionId: "c")
        // The app folds a second edit into the existing row: same id and queued time, new content.
        var edited = row()
        edited.propertiesJson = "{\"name\":\"changed\"}"
        try await db.saveQueueRow(edited)
        let result = try await removal.removeConfirmed(scope: scope, collectionId: "c", confirmed: confirmed)
        XCTAssertEqual(result, .moreToLose)
        let rows = try await db.queuedRows(collectionId: "c")
        XCTAssertEqual(rows.map(\.id), ["q1"])
    }
}
