// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// An edit screen writes the kept edit only over a row that carries its own edit id. A late clip changes a row's text and
/// keeps its id; a version the Outbox switched in brings its own id and is left alone, while the screen's version goes to the
/// other address's row that carries the screen's id (Android `EditDraftGuardTest`).
@MainActor
final class EditDraftGuardTests: XCTestCase {
    private let earlier = AccountScope(userId: "u1", portal: "https://old.example")
    private let current = AccountScope(userId: "u1", portal: "https://new.example")

    private var newKey: String { EditDraft.key(scope: current, collectionId: "c", dataLayerId: "d", layerKey: "points", globalId: "g1") }
    private var oldKey: String { EditDraft.key(scope: earlier, collectionId: "c", dataLayerId: "d", layerKey: "points", globalId: "g1") }
    private var tail: String { EditDraft.tail(scope: current, collectionId: "c", dataLayerId: "d", layerKey: "points", globalId: "g1") }

    private func draft(_ name: String, id: String?) -> EditDraft {
        EditDraft(answers: ["name": .string(name)], original: [:], base: "o1", schemaHash: "h", editId: id)
    }

    private func put(_ db: FieldDatabase, _ key: String, _ name: String, id: String?) async throws {
        try await db.upsert(FormRecord(id: key, schemaJson: draft(name, id: id).json, requiredEngineVersion: nil, cachedAt: "t"))
    }

    private func stored(_ db: FieldDatabase, _ key: String) async -> EditDraft? {
        guard case .readable(let d) = await EditDraft.read(db: db, key: key) else { return nil }
        return d
    }

    func testItsOwnRowIsWrittenOverAndGetsItsId() async throws {
        let db = try FieldDatabase()
        try await put(db, newKey, "mine", id: "A")
        let placed = try await db.placeEditDraft(key: newKey, tail: tail, mine: "A", draft: draft("mine, longer", id: nil), at: "t")
        XCTAssertEqual(placed, .here)
        let row = await stored(db, newKey)
        XCTAssertEqual(row?.editId, "A")
        XCTAssertEqual(row?.answers["name"]?.stringValue, "mine, longer")
    }

    func testAVersionSwappedInIsNotWrittenOverAndTheScreensVersionGoesBeside() async throws {
        let db = try FieldDatabase()
        try await put(db, newKey, "mine", id: "A")
        try await put(db, oldKey, "theirs", id: "B")
        let swapped = try await db.swapOtherVersions(userId: "u1", from: earlier.portal, to: current.portal, at: "t2")
        XCTAssertEqual(swapped, 1)
        let placed = try await db.placeEditDraft(key: newKey, tail: tail, mine: "A", draft: draft("mine, longer", id: nil), at: "t3")
        XCTAssertEqual(placed, .beside)
        let atNew = await stored(db, newKey)
        let atOld = await stored(db, oldKey)
        XCTAssertEqual(atNew?.editId, "B")
        XCTAssertEqual(atNew?.answers["name"]?.stringValue, "theirs")
        XCTAssertEqual(atOld?.editId, "A")
        XCTAssertEqual(atOld?.answers["name"]?.stringValue, "mine, longer")
        let again = try await db.placeEditDraft(key: newKey, tail: tail, mine: "A", draft: draft("mine, longest", id: nil), at: "t4")
        XCTAssertEqual(again, .beside)
        let atOld2 = await stored(db, oldKey)
        XCTAssertEqual(atOld2?.answers["name"]?.stringValue, "mine, longest")
    }

    func testWithNoRowOfItsOwnNothingIsWrittenAndTheOtherVersionStays() async throws {
        let db = try FieldDatabase()
        try await put(db, newKey, "theirs", id: "B")
        let placed = try await db.placeEditDraft(key: newKey, tail: tail, mine: "A", draft: draft("mine", id: nil), at: "t")
        XCTAssertEqual(placed, .nowhere)
        let atNew = await stored(db, newKey)
        let atOld = await stored(db, oldKey)
        XCTAssertEqual(atNew?.answers["name"]?.stringValue, "theirs")
        XCTAssertNil(atOld)
    }

    func testALateClipWhileTheScreenIsOpenKeepsTheRowTheScreensOwnAndASaveLeavesNothingBehind() async throws {
        let db = try FieldDatabase()
        try await put(db, newKey, "mine", id: "A")
        let place = try await db.addClipToStored(scope: current, collectionId: "c", dataLayerId: "d", layerKey: "points", globalId: "g1", path: "memo", blobId: "clip")
        XCTAssertEqual(place, .added)
        let after = await stored(db, newKey)
        XCTAssertEqual(after?.editId, "A")
        XCTAssertEqual(AnswerCodec.toBlobIds(after?.answers["memo"]), ["clip"])
        let placed = try await db.placeEditDraft(key: newKey, tail: tail, mine: "A", draft: draft("mine, more", id: nil), at: "t")
        XCTAssertEqual(placed, .here)
        let removed = try await db.placeEditDraft(key: newKey, tail: tail, mine: "A", draft: nil, at: "t")
        XCTAssertEqual(removed, .here)
        let gone = await stored(db, newKey)
        XCTAssertNil(gone)
    }

    func testASaveRemovesTheScreensOwnVersionAndLeavesTheOtherOne() async throws {
        let db = try FieldDatabase()
        try await put(db, newKey, "mine", id: "A")
        try await put(db, oldKey, "theirs", id: "B")
        _ = try await db.swapOtherVersions(userId: "u1", from: earlier.portal, to: current.portal, at: "t2")
        let placed = try await db.placeEditDraft(key: newKey, tail: tail, mine: "A", draft: nil, at: "t3")
        XCTAssertEqual(placed, .beside)
        let atNew = await stored(db, newKey)
        let atOld = await stored(db, oldKey)
        XCTAssertEqual(atNew?.answers["name"]?.stringValue, "theirs")
        XCTAssertNil(atOld)
    }

    func testARowThatCannotBeReadIsNeverTouched() async throws {
        let db = try FieldDatabase()
        try await db.upsert(FormRecord(id: newKey, schemaJson: "not json", requiredEngineVersion: nil, cachedAt: "t"))
        let placed = try await db.placeEditDraft(key: newKey, tail: tail, mine: "A", draft: draft("mine", id: nil), at: "t")
        XCTAssertEqual(placed, .nowhere)
        let row = try await db.form(id: newKey)
        XCTAssertEqual(row?.schemaJson, "not json")
    }

    func testARowFromBeforeIdsBecomesTheScreensOwnWhenItIsOpenedAndNotBefore() async throws {
        let db = try FieldDatabase()
        try await put(db, newKey, "old row", id: nil)
        let before = try await db.placeEditDraft(key: newKey, tail: tail, mine: "A", draft: draft("x", id: nil), at: "t")
        XCTAssertEqual(before, .nowhere)
        try await db.claimEditDraft(key: newKey, mine: "A")
        let claimed = await stored(db, newKey)
        XCTAssertEqual(claimed?.editId, "A")
        XCTAssertEqual(claimed?.answers["name"]?.stringValue, "old row")
        let after = try await db.placeEditDraft(key: newKey, tail: tail, mine: "A", draft: draft("x", id: nil), at: "t")
        XCTAssertEqual(after, .here)
    }

    func testTwoVersionsWithTheSameTextButDifferentIdsAreNotOtherVersions() async throws {
        let db = try FieldDatabase()
        try await put(db, newKey, "same", id: "A")
        try await put(db, oldKey, "same", id: "B")
        let swapped = try await db.swapOtherVersions(userId: "u1", from: earlier.portal, to: current.portal, at: "t")
        XCTAssertEqual(swapped, 0)
    }
}
