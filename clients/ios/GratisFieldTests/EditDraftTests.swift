// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// An edit left unsaved is kept on the phone and offered again when the record's edit is reopened, still based on the
/// version of the record it began on. Saving or starting over clears it.
@MainActor
final class EditDraftTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")

    private func engine() throws -> FieldEngine { try FieldEngine.load(from: Bundle(for: FieldEngine.self)) }

    private func world() async throws -> (FieldDatabase, FormCaptureSetup) {
        let db = try FieldDatabase()
        let collection = CollectionRecord(id: "c1", title: "C", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: scope.userId, portal: scope.portal)
        let layer = LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                fieldsJson: "[]", schemaHash: "h1", editingPolicy: "open", addable: true, boundFormItemId: "f1")
        try await db.upsert(collection)
        try await db.upsert(layer)
        let form = #"{"schemaVersion":1,"id":"f1","title":"T","questions":[{"id":"name","type":"text","label":"Name"}]}"#
        try await db.upsert(FormRecord(id: "f1", schemaJson: form, requiredEngineVersion: nil, cachedAt: "t"))
        var setup = FormCaptureSetup(collection: collection, layer: layer, scope: scope, featureId: "feat1",
                                     geometry: nil, fix: nil)
        setup.editing = FormEditContext(original: ["name": .string("A")], baseObservationId: "obs1")
        return (db, setup)
    }

    private var key: String {
        EditDraft.key(scope: scope, collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "feat1")
    }

    func testAnEditLeftUnsavedIsOfferedAgainOnTheVersionItBeganOn() async throws {
        let (db, setup) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine())
        XCTAssertNil(first.resumable, "nothing was left before")
        first.controller.answer("name", .string("B"))
        await first.leave()
        let stored = try await db.form(id: key)
        let kept = try XCTUnwrap(EditDraft.decode(stored?.schemaJson))
        XCTAssertEqual(kept.answers["name"], .string("B"))
        XCTAssertEqual(kept.original["name"], .string("A"))
        XCTAssertEqual(kept.base, "obs1")

        // The record changed on the portal meanwhile: the screen is opened on the newer version.
        var newer = setup
        newer.editing = FormEditContext(original: ["name": .string("C")], baseObservationId: "obs2")
        let second = try await FormCaptureModel.prepare(newer, db: db, engine: try engine())
        XCTAssertNotNil(second.resumable, "the earlier edit is offered")
        XCTAssertEqual(second.controller.snapshot.response["name"], .string("C"), "the form opens as the record is")
        await second.resumeEdit()
        XCTAssertEqual(second.controller.snapshot.response["name"], .string("B"), "the person's answer is back")
        XCTAssertEqual(second.setup.editing?.baseObservationId, "obs1", "still based on the version it began on")
        XCTAssertEqual(second.setup.editing?.original["name"], .string("A"))
        XCTAssertNil(second.resumable)
    }

    func testStartingOverClearsTheKeptEdit() async throws {
        let (db, setup) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine())
        first.controller.answer("name", .string("B"))
        await first.leave()
        let second = try await FormCaptureModel.prepare(setup, db: db, engine: try engine())
        XCTAssertNotNil(second.resumable)
        await second.startOver()
        XCTAssertNil(second.resumable)
        let gone = try await db.form(id: key)
        XCTAssertNil(gone)
        let third = try await FormCaptureModel.prepare(setup, db: db, engine: try engine())
        XCTAssertNil(third.resumable)
    }

    func testAnEditThatWasNotTouchedKeepsNothing() async throws {
        let (db, setup) = try await world()
        let first = try await FormCaptureModel.prepare(setup, db: db, engine: try engine())
        await first.leave()
        let stored = try await db.form(id: key)
        XCTAssertNil(stored)
    }
}
