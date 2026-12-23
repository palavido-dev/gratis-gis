// SPDX-License-Identifier: AGPL-3.0-or-later
import GRDB
import XCTest
@testable import GratisField

/// Files held for an edit: released only for the account that owns them, in the write that queues the edit, and swept
/// at launch when an edit the system killed left them behind.
final class HeldEditFilesTests: XCTestCase {
    private func blob(_ db: Database, id: String, globalId: String, fieldKey: String?, owner: String, capturedAt: String, state: String = "held") throws {
        try db.execute(sql: """
            INSERT INTO blob (id, collectionId, dataLayerId, layerKey, globalId, fieldKey, fileName, mimeType, sizeBytes, capturedAt, ownerUserId, portal, state, retryCount)
            VALUES (?, 'c', 'd', 'main', ?, ?, 'a.jpg', 'image/jpeg', 3, ?, ?, 'p', ?, 0)
            """, arguments: [id, globalId, fieldKey, capturedAt, owner, state])
    }

    func testReleaseTakesOnlyThisAccountsFilesOfTheRightKind() throws {
        let q = try DatabaseQueue()
        try FieldDatabase.migrator.migrate(q)
        let scope = AccountScope(userId: "u1", portal: "p")
        try q.write { db in
            try blob(db, id: "mine", globalId: "g1", fieldKey: nil, owner: "u1", capturedAt: "2026-12-14T00:00:00Z")
            try blob(db, id: "theirs", globalId: "g1", fieldKey: nil, owner: "u2", capturedAt: "2026-12-14T00:00:00Z")
            try blob(db, id: "question", globalId: "g1", fieldKey: "q", owner: "u1", capturedAt: "2026-12-14T00:00:00Z")
            try FieldDatabase.release(db, collectionId: "c", dataLayerId: "d", layerKey: "main", globalId: "g1", scope: scope, formFiles: false)
            let states = try Row.fetchAll(db, sql: "SELECT id, state FROM blob ORDER BY id").map { "\($0["id"] as String)=\($0["state"] as String)" }
            XCTAssertEqual(states, ["mine=pending", "question=held", "theirs=held"])
        }
    }

    func testTheLaunchSweepTakesOnlyOldHeldAttachmentsWithNoDraft() throws {
        let q = try DatabaseQueue()
        try FieldDatabase.migrator.migrate(q)
        try q.write { db in
            try db.execute(sql: "INSERT INTO draft (id, collectionId, formId, responseJson, updatedAt) VALUES ('d1', 'c', 'f', '{}', 't')")
            try blob(db, id: "orphan", globalId: "g1", fieldKey: nil, owner: "u1", capturedAt: "2026-12-01T00:00:00Z")
            try blob(db, id: "of-a-draft", globalId: "D1", fieldKey: nil, owner: "u1", capturedAt: "2026-12-01T00:00:00Z")
            try blob(db, id: "fresh", globalId: "g2", fieldKey: nil, owner: "u1", capturedAt: "2026-12-13T00:00:00Z")
            try blob(db, id: "released", globalId: "g1", fieldKey: nil, owner: "u1", capturedAt: "2026-12-01T00:00:00Z", state: "pending")
            XCTAssertEqual(try FieldDatabase.orphanedHeldAttachmentIds(db, before: "2026-12-10T00:00:00Z"), ["orphan"])
        }
    }
}

final class FormPhotoSweepTests: XCTestCase {
    private func photo(_ db: Database, id: String, globalId: String, state: String, capturedAt: String = "2026-12-01T00:00:00Z") throws {
        try db.execute(sql: """
            INSERT INTO blob (id, collectionId, dataLayerId, layerKey, globalId, fieldKey, fileName, mimeType, sizeBytes, capturedAt, state, retryCount)
            VALUES (?, 'c', 'd', 'main', ?, 'photo', 'a.jpg', 'image/jpeg', 3, ?, ?, 0)
            """, arguments: [id, globalId, capturedAt, state])
    }

    /// Record-first sending deletes the queue row while the photos are still to upload. The launch cleanup used to take
    /// them: no draft, no queue row, so "orphaned" whatever their state.
    func testAFormPhotoWaitingToBeSentSurvivesTheLaunchCleanupWithNoQueueRow() throws {
        let q = try DatabaseQueue()
        try FieldDatabase.migrator.migrate(q)
        try q.write { db in
            try photo(db, id: "pending", globalId: "g1", state: "pending")
            try photo(db, id: "uploading", globalId: "g1", state: "uploading")
            try photo(db, id: "failed", globalId: "g1", state: "failed")
            try photo(db, id: "rejected", globalId: "g1", state: "rejected")
            XCTAssertEqual(try FieldDatabase.orphanedFormBlobIds(db, before: "2026-12-10T00:00:00Z"), [])
        }
    }

    func testOnlyAnOldHeldFormPhotoWithNoDraftOrQueueRowIsSwept() throws {
        let q = try DatabaseQueue()
        try FieldDatabase.migrator.migrate(q)
        try q.write { db in
            try db.execute(sql: "INSERT INTO draft (id, collectionId, formId, responseJson, updatedAt) VALUES ('g2', 'c', 'f', '{}', 't')")
            try photo(db, id: "orphan", globalId: "g1", state: "held")
            try photo(db, id: "of-a-draft", globalId: "g2", state: "held")
            try photo(db, id: "fresh", globalId: "g3", state: "held", capturedAt: "2026-12-13T00:00:00Z")
            XCTAssertEqual(try FieldDatabase.orphanedFormBlobIds(db, before: "2026-12-10T00:00:00Z"), ["orphan"])
        }
    }
}

final class PhotoSubmissionTests: XCTestCase {
    func testPhotosAloneAreListedAsAPhotoUpdateAndKeepAnEarlierOp() throws {
        let q = try DatabaseQueue()
        try FieldDatabase.migrator.migrate(q)
        let scope = AccountScope(userId: "u1", portal: "p")
        try q.write { db in
            try SubmissionRecord.photosAdded(collectionId: "c", dataLayerId: "d", layerKey: "main", globalId: "g1", scope: scope, in: db)
            XCTAssertEqual(try String.fetchAll(db, sql: "SELECT op FROM submission"), ["photo"])
            try db.execute(sql: "UPDATE submission SET op = 'insert'")
            try SubmissionRecord.photosAdded(collectionId: "c", dataLayerId: "d", layerKey: "main", globalId: "g1", scope: scope, in: db)
            XCTAssertEqual(try String.fetchAll(db, sql: "SELECT op FROM submission"), ["insert"])
        }
    }
}
