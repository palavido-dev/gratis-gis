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
}
