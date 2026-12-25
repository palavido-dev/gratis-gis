// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// A recording that finishes after its form was left (Android `LateClipsTest`).
final class LateClipTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")

    private func answers(_ json: String) -> JSONObject { JSONValue.parse(json)?.objectValue ?? [:] }

    private func draft(_ json: String) -> DraftRecord {
        DraftRecord(id: "g1", collectionId: "c", formId: "f", layerKey: "pts", dataLayerId: "dl", responseJson: json,
                    updatedAt: "2026-12-25T10:00:00Z", ownerUserId: scope.userId, portal: scope.portal, geometryJson: nil, gpsFixJson: nil)
    }

    private func add(_ db: FieldDatabase, path: String = "memo", counts: [String: Int] = [:], id: String = "clip") async throws -> Bool {
        try await db.addClipToStored(scope: scope, collectionId: "c", dataLayerId: "dl", layerKey: "pts", globalId: "g1", path: path, counts: counts, blobId: id)
    }

    func testAClipGoesIntoTheStoredDraftOfItsRecord() async throws {
        let db = try FieldDatabase()
        try await db.saveDraft(draft(#"{"name":"a"}"#))
        let added = try await add(db)
        XCTAssertTrue(added)
        let stored = try await db.draft(id: "g1")
        let json = JSONValue.parse(stored?.responseJson ?? "")?.objectValue ?? [:]
        XCTAssertEqual(AnswerCodec.toBlobIds(json["memo"]), ["clip"])
        XCTAssertEqual(json["name"], .string("a"))
    }

    func testAClipGoesIntoAKeptEditAndTheEditKeepsItsBase() async throws {
        let db = try FieldDatabase()
        let key = EditDraft.key(scope: scope, collectionId: "c", dataLayerId: "dl", layerKey: "pts", globalId: "g1")
        let kept = EditDraft(answers: answers(#"{"name":"a"}"#), original: answers(#"{"name":"o"}"#), base: "obs1", schemaHash: "h")
        try await db.upsert(FormRecord(id: key, schemaJson: kept.json, requiredEngineVersion: nil, cachedAt: "t"))
        let added = try await add(db)
        XCTAssertTrue(added)
        guard case .readable(let now) = await EditDraft.read(db: db, key: key) else { return XCTFail("kept edit lost") }
        XCTAssertEqual(AnswerCodec.toBlobIds(now.answers["memo"]), ["clip"])
        XCTAssertEqual(now.original, kept.original)
        XCTAssertEqual(now.base, "obs1")
    }

    func testNoDraftAndNoKeptEditMeansNowhereToPutIt() async throws {
        let db = try FieldDatabase()
        let added = try await add(db)
        XCTAssertFalse(added)
    }

    func testAnUnreadableKeptEditIsLeftExactlyAsItIs() async throws {
        let db = try FieldDatabase()
        let key = EditDraft.key(scope: scope, collectionId: "c", dataLayerId: "dl", layerKey: "pts", globalId: "g1")
        try await db.upsert(FormRecord(id: key, schemaJson: "not json", requiredEngineVersion: nil, cachedAt: "t"))
        let added = try await add(db)
        XCTAssertFalse(added)
        let row = try await db.form(id: key)
        XCTAssertEqual(row?.schemaJson, "not json")
    }

    func testADraftOfAnotherPersonIsNotTouched() async throws {
        let db = try FieldDatabase()
        var other = draft("{}")
        other.ownerUserId = "someone-else"
        try await db.saveDraft(other)
        let added = try await add(db)
        XCTAssertFalse(added)
        let stored = try await db.draft(id: "g1")
        XCTAssertEqual(stored?.responseJson, "{}")
    }

    func testAnEntryClipLandsOnlyWhenTheGroupStillHasTheSameNumberOfEntries() async throws {
        let db = try FieldDatabase()
        try await db.saveDraft(draft(#"{"visits":[{"note":"a"},{"note":"b"}]}"#))
        // Recorded for entry 2 of 3 entries; one has been removed since, so index 1 may be another entry now.
        let stale = try await add(db, path: "visits[1].memo", counts: ["visits": 3])
        XCTAssertFalse(stale)
        var stored = try await db.draft(id: "g1")
        XCTAssertEqual(stored?.responseJson, JSONValue.parse(#"{"visits":[{"note":"a"},{"note":"b"}]}"#)?.jsonString ?? "", "the draft is unchanged")
        let same = try await add(db, path: "visits[1].memo", counts: ["visits": 2])
        XCTAssertTrue(same)
        stored = try await db.draft(id: "g1")
        let entries = JSONValue.parse(stored?.responseJson ?? "")?["visits"]
        guard case .array(let list)? = entries else { return XCTFail("group lost") }
        XCTAssertNil(list[0].objectValue?["memo"])
        XCTAssertEqual(AnswerCodec.toBlobIds(list[1].objectValue?["memo"]), ["clip"])
    }

    func testEntryCountsNameEveryGroupOnThePath() {
        let response = answers(#"{"visits":[{"a":1},{"a":2}],"top":"x"}"#)
        XCTAssertEqual(LateClips.entryCounts(response, path: "visits[1].memo"), ["visits": 2])
        XCTAssertEqual(LateClips.entryCounts(response, path: "top"), [:])
    }
}
