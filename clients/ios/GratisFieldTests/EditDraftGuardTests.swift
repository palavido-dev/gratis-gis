// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// An edit screen writes the kept edit only over a row that is its own. When the Outbox has put the other version of the
/// record's edit there, that row is left as it is and the screen's version goes to the row that holds its earlier text, so
/// neither version is lost (Android `EditDraftGuardTest`).
@MainActor
final class EditDraftGuardTests: XCTestCase {
    private let earlier = AccountScope(userId: "u1", portal: "https://old.example")
    private let current = AccountScope(userId: "u1", portal: "https://new.example")

    private var newKey: String { EditDraft.key(scope: current, collectionId: "c", dataLayerId: "d", layerKey: "points", globalId: "g1") }
    private var oldKey: String { EditDraft.key(scope: earlier, collectionId: "c", dataLayerId: "d", layerKey: "points", globalId: "g1") }
    private var tail: String { EditDraft.tail(scope: current, collectionId: "c", dataLayerId: "d", layerKey: "points", globalId: "g1") }

    private func text(_ name: String) -> String {
        EditDraft(answers: ["name": .string(name)], original: [:], base: "o1", schemaHash: "h").json
    }

    private func put(_ db: FieldDatabase, _ key: String, _ name: String) async throws {
        try await db.upsert(FormRecord(id: key, schemaJson: text(name), requiredEngineVersion: nil, cachedAt: "t"))
    }

    private func name(_ db: FieldDatabase, _ key: String) async -> String? {
        guard case .readable(let d) = await EditDraft.read(db: db, key: key) else { return nil }
        return d.answers["name"]?.stringValue
    }

    private func fingerprint(_ db: FieldDatabase, _ key: String) async throws -> String {
        let row = try await db.form(id: key)
        return EditDraft.fingerprint(try XCTUnwrap(row).schemaJson)
    }

    func testItsOwnRowIsWrittenOver() async throws {
        let db = try FieldDatabase()
        try await put(db, newKey, "mine")
        let own = try await fingerprint(db, newKey)
        let placed = try await db.placeEditDraft(key: newKey, tail: tail, known: [own], text: text("mine, longer"), at: "t")
        XCTAssertEqual(placed.at, .here)
        let n = await name(db, newKey)
        XCTAssertEqual(n, "mine, longer")
    }

    func testAVersionSwappedInIsNotWrittenOverAndTheScreensVersionGoesBeside() async throws {
        let db = try FieldDatabase()
        try await put(db, newKey, "mine")
        let mine = try await fingerprint(db, newKey)
        try await put(db, oldKey, "theirs")
        let swapped = try await db.swapOtherVersions(userId: "u1", from: earlier.portal, to: current.portal, at: "t2")
        XCTAssertEqual(swapped, 1)
        let placed = try await db.placeEditDraft(key: newKey, tail: tail, known: [mine], text: text("mine, longer"), at: "t3")
        XCTAssertEqual(placed.at, .beside)
        let atNew = await name(db, newKey)
        let atOld = await name(db, oldKey)
        XCTAssertEqual(atNew, "theirs")
        XCTAssertEqual(atOld, "mine, longer")
        let made = try XCTUnwrap(placed.made)
        let again = try await db.placeEditDraft(key: newKey, tail: tail, known: [mine, made], text: text("mine, longest"), at: "t4")
        XCTAssertEqual(again.at, .beside)
        let atNew2 = await name(db, newKey)
        let atOld2 = await name(db, oldKey)
        XCTAssertEqual(atNew2, "theirs")
        XCTAssertEqual(atOld2, "mine, longest")
    }

    func testWithNoRowOfItsOwnNothingIsWrittenAndTheOtherVersionStays() async throws {
        let db = try FieldDatabase()
        try await put(db, newKey, "theirs")
        let placed = try await db.placeEditDraft(key: newKey, tail: tail, known: ["not-a-row-here"], text: text("mine"), at: "t")
        XCTAssertEqual(placed.at, .nowhere)
        let atNew = await name(db, newKey)
        let atOld = await name(db, oldKey)
        XCTAssertEqual(atNew, "theirs")
        XCTAssertNil(atOld)
    }

    func testSavingRemovesTheScreensOwnVersionAndLeavesTheOtherOne() async throws {
        let db = try FieldDatabase()
        try await put(db, newKey, "mine")
        let mine = try await fingerprint(db, newKey)
        try await put(db, oldKey, "theirs")
        _ = try await db.swapOtherVersions(userId: "u1", from: earlier.portal, to: current.portal, at: "t2")
        let placed = try await db.placeEditDraft(key: newKey, tail: tail, known: [mine], text: nil, at: "t3")
        XCTAssertEqual(placed.at, .beside)
        let atNew = await name(db, newKey)
        let atOld = await name(db, oldKey)
        XCTAssertEqual(atNew, "theirs")
        XCTAssertNil(atOld)
    }

    func testARowThatCannotBeReadIsNeverTouched() async throws {
        let db = try FieldDatabase()
        try await db.upsert(FormRecord(id: newKey, schemaJson: "not json", requiredEngineVersion: nil, cachedAt: "t"))
        let placed = try await db.placeEditDraft(key: newKey, tail: tail, known: [EditDraft.fingerprint("not json")], text: text("mine"), at: "t")
        XCTAssertEqual(placed.at, .nowhere)
        let row = try await db.form(id: newKey)
        XCTAssertEqual(row?.schemaJson, "not json")
    }

    func testALateClipAfterTheSwapChangesOnlyTheRowItWasGivenAndOverwritesNothing() async throws {
        let db = try FieldDatabase()
        try await put(db, newKey, "mine")
        try await put(db, oldKey, "theirs")
        _ = try await db.swapOtherVersions(userId: "u1", from: earlier.portal, to: current.portal, at: "t2")
        let place = try await db.addClipToStored(scope: current, collectionId: "c", dataLayerId: "d", layerKey: "points", globalId: "g1", path: "memo", blobId: "clip")
        XCTAssertEqual(place, .added)
        guard case .readable(let now) = await EditDraft.read(db: db, key: newKey) else { return XCTFail("kept edit lost") }
        XCTAssertEqual(now.answers["name"]?.stringValue, "theirs")
        XCTAssertEqual(AnswerCodec.toBlobIds(now.answers["memo"]), ["clip"])
        let atOld = await name(db, oldKey)
        XCTAssertEqual(atOld, "mine")
    }
}
