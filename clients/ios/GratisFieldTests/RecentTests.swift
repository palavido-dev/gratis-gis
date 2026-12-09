// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class RecentTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")

    private func q(_ status: String, global: String = "f1", owner: String = "u1") -> QueueRecord {
        QueueRecord(id: UUID().uuidString, collectionId: "c1", op: "insert", dataLayerId: "dl", layerKey: "pts", globalId: global,
                    geometryJson: nil, propertiesJson: nil, queuedAt: "2026-12-08T10:00:00.000Z", schemaHash: "h", syncStatus: status,
                    failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: owner, baseObservationId: nil,
                    conflictCurrentJson: nil, portal: scope.portal, mayHaveReachedServer: false)
    }

    private func blob(_ state: String, global: String = "f1") -> BlobRecord {
        BlobRecord(id: UUID().uuidString, collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: global, fieldKey: "pics",
                   fileName: "a.jpg", mimeType: "image/jpeg", sizeBytes: 3, capturedAt: "2026-12-08T10:00:00.000Z",
                   ownerUserId: "u1", portal: scope.portal, state: state)
    }

    private func saved(_ at: String, global: String = "f1", op: String = "insert", owner: String = "u1") -> SubmissionRecord {
        SubmissionRecord(id: SubmissionRecord.idOf("c1", "dl", "pts", global), collectionId: "c1", dataLayerId: "dl", layerKey: "pts",
                         globalId: global, op: op, at: at, lat: 2, lon: 1, ownerUserId: owner, portal: scope.portal)
    }

    func testTheWorstStateWins() {
        XCTAssertEqual(RecentModel.stateOf([q("pending"), q("rejected")]), .failed)
        XCTAssertEqual(RecentModel.stateOf([q("pending"), q("syncing")]), .sending)
        XCTAssertEqual(RecentModel.stateOf([q("pending")]), .waiting)
        XCTAssertEqual(RecentModel.stateOf([]), .sent)
    }

    func testASentRecordWithPhotosStillOnThePhoneSaysPhotosAndAFailedPhotoSaysFailed() {
        XCTAssertEqual(RecentModel.stateOf([], photos: [blob("pending")]), .photos)
        XCTAssertEqual(RecentModel.stateOf([], photos: [blob("uploading")]), .photos)
        XCTAssertEqual(RecentModel.stateOf([], photos: [blob("failed")]), .failed)
        XCTAssertEqual(RecentModel.stateOf([], photos: [blob("insert-sent")]), .sent)
    }

    func testRowsAreThisAccountsOwnNewestFirstAndNotBeforeSince() {
        let since = SubmissionRecord.stampDate("2026-12-08T00:00:00.000Z")!
        let rows = RecentModel.rows(
            saved: [saved("2026-12-08T09:00:00.000Z", global: "a"), saved("2026-12-08T11:00:00.000Z", global: "b"),
                    saved("2026-12-07T23:00:00.000Z", global: "old"), saved("2026-12-08T10:00:00.000Z", global: "other", owner: "u2")],
            queue: [q("pending", global: "b")], blobs: [], labels: ["dl/pts": "Trail issue"], scope: scope, since: since)
        XCTAssertEqual(rows.map(\.globalId), ["b", "a"])
        XCTAssertEqual(rows.map(\.state), [.waiting, .sent])
        XCTAssertEqual(rows.first?.layerLabel, "Trail issue")
    }

    func testAQueueRowOfAnotherAccountDoesNotMakeMyRecordWaiting() {
        let since = SubmissionRecord.stampDate("2026-12-08T00:00:00.000Z")!
        let rows = RecentModel.rows(saved: [saved("2026-12-08T09:00:00.000Z", global: "a")], queue: [q("pending", global: "a", owner: "u2")],
                                    blobs: [], labels: [:], scope: scope, since: since)
        XCTAssertEqual(rows.first?.state, .sent)
        XCTAssertEqual(rows.first?.layerLabel, "pts")
    }

    func testRowsGroupByLocalDayNewestDayFirst() {
        var cal = Calendar(identifier: .gregorian)
        cal.timeZone = TimeZone(identifier: "UTC")!
        func row(_ at: String, _ g: String) -> RecentRow {
            RecentRow(id: g, dataLayerId: "dl", layerKey: "pts", globalId: g, layerLabel: "L", op: "insert",
                      at: SubmissionRecord.stampDate(at)!, lat: nil, lon: nil, state: .sent)
        }
        let groups = RecentModel.byDay([row("2026-12-08T11:00:00.000Z", "a"), row("2026-12-08T09:00:00.000Z", "b"), row("2026-12-06T09:00:00.000Z", "c")], calendar: cal)
        XCTAssertEqual(groups.map { $0.rows.map(\.id) }, [["a", "b"], ["c"]])
    }

    func testTheCentreOfAShapeIsTheMiddleOfItsBox() {
        let point = SubmissionRecord.centre(of: JSONValue.parse(#"{"type":"Point","coordinates":[-117.6,34.0]}"#))
        XCTAssertEqual(point?.lat, 34.0); XCTAssertEqual(point?.lon, -117.6)
        let line = SubmissionRecord.centre(of: JSONValue.parse(#"{"type":"LineString","coordinates":[[0,0],[2,4]]}"#))
        XCTAssertEqual(line?.lat, 2); XCTAssertEqual(line?.lon, 1)
        XCTAssertNil(SubmissionRecord.centre(of: nil))
    }

    func testQueueingAnInsertLeavesASubmissionAndSendingItDoesNotRemoveIt() async throws {
        let db = try FieldDatabase()
        var row = q("pending")
        row.geometryJson = #"{"type":"Point","coordinates":[1,2]}"#
        try await db.enqueueInsert(row, deletingDraft: "none")
        let since = SubmissionRecord.stamp(Date().addingTimeInterval(-60))
        var found = try await db.submissions(collectionId: "c1", since: since)
        XCTAssertEqual(found.map(\.globalId), ["f1"])
        XCTAssertEqual(found.first?.op, "insert")
        XCTAssertEqual(found.first?.lat, 2)
        // The queue forgets a sent row; the log keeps it.
        try await db.deleteQueueRow(collectionId: "c1", id: row.id)
        found = try await db.submissions(collectionId: "c1", since: since)
        XCTAssertEqual(found.count, 1)
    }
}
