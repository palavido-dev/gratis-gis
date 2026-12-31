// SPDX-License-Identifier: AGPL-3.0-or-later
import UIKit
import XCTest
@testable import GratisField

/// A required choice question whose pick list is not on the phone: Submit asks for the list first; if it does not come the
/// record is kept as a draft, photos and all, and the person is told so.
@MainActor
final class RequiredListDraftTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")
    private var tmp: URL!

    override func setUp() async throws {
        tmp = FileManager.default.temporaryDirectory.appendingPathComponent("reqlist-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
    }

    private func engine() throws -> FieldEngine { try FieldEngine.load(from: Bundle(for: FieldEngine.self)) }

    private func world() async throws -> (FieldDatabase, FormCaptureSetup, BlobStore) {
        let db = try FieldDatabase()
        let collection = CollectionRecord(id: "c1", title: "C", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: scope.userId, portal: scope.portal)
        let layer = LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                fieldsJson: "[]", schemaHash: "h1", editingPolicy: "open", addable: true, boundFormItemId: "f1")
        try await db.upsert(collection)
        try await db.upsert(layer)
        let form = #"{"schemaVersion":1,"id":"f1","title":"T","questions":[{"id":"soil","type":"select-one","label":"Soil","required":true,"pickListId":"p1","choices":[]},{"id":"name","type":"text","label":"Name","required":true},{"id":"pics","type":"photo","label":"Pics"}]}"#
        try await db.upsert(FormRecord(id: "f1", schemaJson: form, requiredEngineVersion: nil, cachedAt: "t"))
        let setup = FormCaptureSetup(collection: collection, layer: layer, scope: scope, featureId: "f1",
                                     geometry: Geometries.geoJSON(.point, [LatLon(lat: 33.5, lon: -117.2)]), fix: nil)
        return (db, setup, BlobStore(supportDir: tmp, db: db))
    }

    private func png() throws -> Data {
        try XCTUnwrap(UIGraphicsImageRenderer(size: CGSize(width: 40, height: 40)).image { c in
            UIColor.blue.setFill(); c.fill(CGRect(x: 0, y: 0, width: 40, height: 40)) }.pngData())
    }

    private let list: JSONValue = .object(["entries": .array([.object(["code": .string("clay"), "label": .string("Clay")])])])

    func testWithNoListTheRecordIsKeptAsADraftWithItsPhotosAndThePersonIsTold() async throws {
        let (db, setup, store) = try await world()
        let m = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store, fetchPickList: { _ in nil })
        let support = try XCTUnwrap(m.photos)
        let added = try await support.add(questionKey: "pics", image: try png())
        m.controller.setBlobs("pics", ids: [added.record.id], facts: [:])
        let sent = await m.submit()
        XCTAssertFalse(sent, "nothing is sent while the question cannot be answered")
        XCTAssertEqual(m.message, String(localized: "form_saved_draft_list"))
        XCTAssertNotNil(m.controller.snapshot.errors["name"], "the ordinary check still shows what else is missing")
        let draft = try await db.draft(id: "f1")
        XCTAssertNotNil(draft, "the draft is kept")
        XCTAssertTrue(draft?.responseJson.contains(added.record.id) == true, "and it still names the photo")
        let row = try await db.blob(id: added.record.id)
        XCTAssertEqual(row?.state, "held", "the photo is still held, not sent and not deleted")
        let queued = try await db.queuedRows(collectionId: "c1")
        XCTAssertTrue(queued.isEmpty)
    }

    func testWhenTheListArrivesTheQuestionTakesItsChoicesAndTheAnswerCanBeGiven() async throws {
        let (db, setup, store) = try await world()
        let m = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store,
                                                   fetchPickList: { _ in PickListRefs.Fetched(type: "pick_list", data: self.list) })
        XCTAssertEqual(WebOnlyQuestions.waitingForList(WebOnlyQuestions.of(m.controller.model, m.controller.snapshot)), [],
                       "the list was fetched when the form opened")
        // A form opened with no signal, then the list arrives at Submit.
        let (db2, setup2, store2) = try await world()
        var online = false
        let late = try await FormCaptureModel.prepare(setup2, db: db2, engine: try engine(), blobs: store2,
                                                      fetchPickList: { _ in online ? PickListRefs.Fetched(type: "pick_list", data: self.list) : nil })
        XCTAssertEqual(WebOnlyQuestions.waitingForList(WebOnlyQuestions.of(late.controller.model, late.controller.snapshot)), ["Soil"])
        online = true
        let sent = await late.submit()
        XCTAssertFalse(sent, "the form stays open for the answer")
        XCTAssertNil(late.message)
        XCTAssertEqual(WebOnlyQuestions.waitingForList(WebOnlyQuestions.of(late.controller.model, late.controller.snapshot)), [])
        late.controller.answer("soil", .string("clay"))
        late.controller.answer("name", .string("A"))
        let again = await late.submit()
        XCTAssertTrue(again, "and it is sent as usual once answered")
        _ = (db, m)
    }

    func testAnEditWithNoListStaysOpenAndSaysTheChangeIsNotSaved() async throws {
        let (db, setup, store) = try await world()
        var edit = setup
        edit.editing = FormEditContext(original: ["name": .string("A")], baseObservationId: "obs-1")
        let m = try await FormCaptureModel.prepare(edit, db: db, engine: try engine(), blobs: store, fetchPickList: { _ in nil })
        let sent = await m.submit()
        XCTAssertFalse(sent)
        XCTAssertEqual(m.message, String(localized: "form_edit_list_missing"))
        let draft = try await db.draft(id: "f1")
        XCTAssertNil(draft, "an edit has no draft, so none is claimed")
        let queued = try await db.queuedRows(collectionId: "c1")
        XCTAssertTrue(queued.isEmpty)
    }

    func testOnlyTheListThatWasWaitingForCountsAsArrived() async throws {
        let (db, setup, store) = try await world()
        // An optional list question is fetched at Submit too, but it is not the one holding the form up.
        let form = #"{"schemaVersion":1,"id":"f1","title":"T","questions":[{"id":"soil","type":"select-one","label":"Soil","required":true,"pickListId":"p1","choices":[]},{"id":"extra","type":"select-one","label":"Extra","pickListId":"p2","choices":[]}]}"#
        try await db.upsert(FormRecord(id: "f1", schemaJson: form, requiredEngineVersion: nil, cachedAt: "t"))
        let m = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store,
                                                   fetchPickList: { id in id == "p2" ? PickListRefs.Fetched(type: "pick_list", data: self.list) : nil })
        let sent = await m.submit()
        XCTAssertFalse(sent)
        XCTAssertEqual(m.message, String(localized: "form_saved_draft_list"), "the waiting list did not come, so the person is told")
    }
}
