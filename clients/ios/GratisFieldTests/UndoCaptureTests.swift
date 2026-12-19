// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// Undo for the record just saved: it goes only while it is still waiting to be sent.
final class UndoCaptureTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://p.example")

    private func insertRow(status: String = "pending", mayHaveReachedServer: Bool = false, owner: String = "u1") -> QueueRecord {
        QueueRecord(
            id: UUID().uuidString, collectionId: "c1", op: "insert", dataLayerId: "d1", layerKey: "points", globalId: "g1",
            geometryJson: #"{"type":"Point","coordinates":[-81.6,38.3]}"#, propertiesJson: #"{"name":"x"}"#,
            queuedAt: SubmissionRecord.stamp(Date()), schemaHash: "h", syncStatus: status, failureJson: nil, lastAttemptAt: nil,
            retryCount: nil, ownerUserId: owner, baseObservationId: nil, conflictCurrentJson: nil, portal: scope.portal,
            mayHaveReachedServer: mayHaveReachedServer)
    }

    private func saved(_ row: QueueRecord) async throws -> FieldDatabase {
        let db = try FieldDatabase()
        try await db.enqueueInsert(row, deletingDraft: row.globalId)
        return db
    }

    func testUndoDropsAWaitingInsertAndItsRecentEntry() async throws {
        let db = try await saved(insertRow())
        let recent = try await db.submissions(collectionId: "c1", since: "2000-01-01T00:00:00.000Z")
        XCTAssertEqual(recent.count, 1)

        let gone = try await db.undoInsert(collectionId: "c1", dataLayerId: "d1", layerKey: "points", globalId: "g1", scope: scope)

        XCTAssertNotNil(gone)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertTrue(rows.isEmpty)
        let after = try await db.submissions(collectionId: "c1", since: "2000-01-01T00:00:00.000Z")
        XCTAssertTrue(after.isEmpty)
    }

    func testUndoLeavesARowThatIsBeingSent() async throws {
        let db = try await saved(insertRow(status: "syncing"))
        let gone = try await db.undoInsert(collectionId: "c1", dataLayerId: "d1", layerKey: "points", globalId: "g1", scope: scope)
        XCTAssertNil(gone)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows.count, 1)
    }

    func testUndoLeavesARowThatMayHaveReachedTheServer() async throws {
        let db = try await saved(insertRow(mayHaveReachedServer: true))
        let gone = try await db.undoInsert(collectionId: "c1", dataLayerId: "d1", layerKey: "points", globalId: "g1", scope: scope)
        XCTAssertNil(gone)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows.count, 1)
    }

    func testUndoLeavesAnotherAccountsRow() async throws {
        let db = try await saved(insertRow(owner: "someone-else"))
        let gone = try await db.undoInsert(collectionId: "c1", dataLayerId: "d1", layerKey: "points", globalId: "g1", scope: scope)
        XCTAssertNil(gone)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows.count, 1)
    }
}
