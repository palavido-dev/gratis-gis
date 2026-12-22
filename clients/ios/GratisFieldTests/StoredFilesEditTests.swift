// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// Taking a file the record already holds off a photo, signature, audio or file question while editing.
@MainActor
final class StoredFilesEditTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")

    private func d(_ key: String) -> JSONValue { .object(["name": .string("\(key).jpg"), "key": .string(key), "url": .string("https://s.test/\(key)")]) }

    private func world() async throws -> (FieldDatabase, CollectionRecord, LayerRecord) {
        let db = try FieldDatabase()
        let collection = CollectionRecord(id: "c1", title: "C", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: scope.userId, portal: scope.portal)
        let layer = LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                fieldsJson: "[]", schemaHash: "h1", editingPolicy: "open", addable: true, boundFormItemId: "f1")
        try await db.upsert(collection)
        try await db.upsert(layer)
        let form = #"{"schemaVersion":1,"id":"f1","title":"T","questions":[{"id":"name","type":"text","label":"Name"},{"id":"pics","type":"photo","label":"Pics"}]}"#
        try await db.upsert(FormRecord(id: "f1", schemaJson: form, requiredEngineVersion: nil, cachedAt: "t"))
        return (db, collection, layer)
    }

    private func opened(_ stored: [JSONValue]) async throws -> (FormCaptureModel, FieldDatabase) {
        let (db, c, l) = try await world()
        var s = FormCaptureSetup(collection: c, layer: l, scope: scope, featureId: "f1", geometry: nil, fix: nil)
        s.editing = FormEditContext(original: ["name": .string("A"), "pics": .array(stored)], baseObservationId: "obs-1")
        let m = try await FormCaptureModel.prepare(s, db: db, engine: try FieldEngine.load(from: Bundle(for: FieldEngine.self)))
        return (m, db)
    }

    private func sent(_ db: FieldDatabase) async throws -> JSONObject {
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows.count, 1)
        return try XCTUnwrap(JSONValue.parse(rows[0].propertiesJson ?? "")?.objectValue)
    }

    func testTheEditFormOpensWithTheStoredFilesListedByName() async throws {
        let (m, _) = try await opened([d("a"), d("b")])
        XCTAssertEqual(FormReadout.fileNames(m.controller.snapshot.response["pics"], [:]), ["a.jpg", "b.jpg"])
    }

    func testTakingOneOfTwoStoredFilesOffSendsTheOneThatIsLeft() async throws {
        let (m, db) = try await opened([d("a"), d("b")])
        m.controller.removeStored("pics", at: 0)
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let props = try await sent(db)
        XCTAssertEqual(props["pics"], .array([d("b")]))
        XCTAssertNil(props["name"], "nothing else changed")
    }

    func testTakingTheLastStoredFileOffSendsAnEmptyList() async throws {
        let (m, db) = try await opened([d("a")])
        m.controller.removeStored("pics", at: 0)
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let props = try await sent(db)
        XCTAssertEqual(props["pics"], .array([]), "an empty list, as Android sends")
    }

    func testAnEditThatRemovesNothingNeverTouchesTheFiles() async throws {
        let (m, db) = try await opened([d("a"), d("b")])
        m.controller.answer("name", .string("B"), raw: "B")
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let props = try await sent(db)
        XCTAssertNil(props["pics"])
    }

    func testAnAnswerThatIsMerelyMissingIsNotReadAsARemoval() async throws {
        let (m, db) = try await opened([d("a")])
        // Gone from the answer without the person using Remove: not a request to delete the file.
        m.controller.answer("pics", nil)
        m.controller.answer("name", .string("B"), raw: "B")
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let props = try await sent(db)
        XCTAssertNil(props["pics"])
    }

    func testAnIndexThatIsNotThereRemovesNothing() async throws {
        let (m, _) = try await opened([d("a")])
        m.controller.removeStored("pics", at: 3)
        XCTAssertEqual(AnswerCodec.storedCount(m.controller.snapshot.response["pics"]), 1)
    }

    func testRemovingOneStoredFileAndAddingANewOneKeepsTheRestAndAsksForNoFallback() async throws {
        let (m, db) = try await opened([d("a"), d("b")])
        m.controller.removeStored("pics", at: 1)
        m.controller.setBlobs("pics", ids: ["new-1"], facts: [:])
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let props = try await sent(db)
        XCTAssertEqual(props["pics"], .array([d("a")]), "the update names the files that stay; the new one goes up with it")
    }

    func testRemovingEveryStoredFileAndAddingANewOneSendsAnEmptyListNotTheCachedOne() async throws {
        let (m, db) = try await opened([d("a")])
        m.controller.removeStored("pics", at: 0)
        m.controller.setBlobs("pics", ids: ["new-1"], facts: [:])
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let props = try await sent(db)
        XCTAssertEqual(props["pics"], .array([]), "an empty list, so the drain does not fall back to the record's old copy")
    }

    func testAddingAPhotoWithoutRemovingAnyKeepsTheStoredOnes() async throws {
        let (m, db) = try await opened([d("a")])
        m.controller.setBlobs("pics", ids: ["new-1"], facts: [:])
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let props = try await sent(db)
        XCTAssertEqual(props["pics"], .array([d("a")]))
    }
}
