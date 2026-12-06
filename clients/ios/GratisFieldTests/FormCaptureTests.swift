// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

@MainActor
final class FormCaptureTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")
    private let formText = """
    {"schemaVersion":1,"id":"f1","title":"T","questions":[
      {"id":"name","type":"text","label":"Name","required":true},
      {"id":"depth","type":"number","label":"Depth"}]}
    """
    private let fields = """
    [{"name":"gps_accuracy_m","type":"double"},{"name":"gps_below_requirement","type":"boolean"}]
    """

    private func engine() throws -> FieldEngine { try FieldEngine.load(from: Bundle(for: FieldEngine.self)) }

    private func world(collectionData: String = "{}", hash: String = "h1") async throws -> (FieldDatabase, CollectionRecord, LayerRecord) {
        let db = try FieldDatabase()
        let collection = CollectionRecord(id: "c1", title: "C", mapId: "m", dataJson: collectionData, downloadedAt: "t",
                                          ownerUserId: scope.userId, portal: scope.portal)
        let layer = LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                fieldsJson: fields, schemaHash: hash, editingPolicy: "open", addable: true, boundFormItemId: "f1")
        try await db.upsert(collection)
        try await db.upsert(layer)
        try await db.upsert(FormRecord(id: "f1", schemaJson: formText, requiredEngineVersion: nil, cachedAt: "t"))
        return (db, collection, layer)
    }

    private func setup(_ c: CollectionRecord, _ l: LayerRecord, fix: GpsFix? = nil, id: String = "feat-1") -> FormCaptureSetup {
        let point = Geometries.geoJSON(.point, [LatLon(lat: fix?.lat ?? 33.5, lon: fix?.lon ?? -117.2)])
        return FormCaptureSetup(collection: c, layer: l, scope: scope, featureId: id, geometry: point, fix: fix)
    }

    func testSubmittingQueuesAnInsertWithTheAnswersAndTheShapeAndDropsTheDraft() async throws {
        let (db, c, l) = try await world()
        let m = try await FormCaptureModel.prepare(setup(c, l), db: db, engine: try engine())
        let draftAtOpen = try await db.draft(id: "feat-1")
        XCTAssertNotNil(draftAtOpen, "a placed shape is kept the moment the form opens")
        m.controller.answer("name", .string("Pool A"), raw: "Pool A")
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows[0].op, "insert")
        XCTAssertEqual(rows[0].syncStatus, "pending")
        XCTAssertEqual(rows[0].globalId, "feat-1")
        XCTAssertEqual(rows[0].ownerUserId, "u1")
        XCTAssertEqual(rows[0].schemaHash, "h1")
        XCTAssertTrue(rows[0].propertiesJson?.contains("Pool A") ?? false)
        XCTAssertTrue(rows[0].geometryJson?.contains("Point") ?? false)
        let draftAfter = try await db.draft(id: "feat-1")
        XCTAssertNil(draftAfter)
    }

    func testAnInvalidFormQueuesNothingAndKeepsTheDraft() async throws {
        let (db, c, l) = try await world()
        let m = try await FormCaptureModel.prepare(setup(c, l), db: db, engine: try engine())
        let ok = await m.submit()
        XCTAssertFalse(ok)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertTrue(rows.isEmpty)
        XCTAssertNotNil(m.controller.snapshot.errors["name"])
        let draft = try await db.draft(id: "feat-1")
        XCTAssertNotNil(draft)
    }

    func testALooseFixIsFlaggedForReviewWhenTheCollectionRequiresBetter() async throws {
        let (db, c, l) = try await world(collectionData: #"{"gpsAccuracy":{"requiredM":5}}"#)
        let fix = GpsFix(lat: 33.5, lon: -117.2, accuracyM: 12, fixAtMs: 1, elapsedMs: 1)
        let m = try await FormCaptureModel.prepare(setup(c, l, fix: fix), db: db, engine: try engine())
        m.controller.answer("name", .string("x"), raw: "x")
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let row = try await db.queuedRows(collectionId: "c1")[0]
        guard case .object(let p)? = JSONValue.parse(row.propertiesJson ?? "") else { return XCTFail("properties") }
        XCTAssertEqual(p["gps_accuracy_m"], .number(12))
        XCTAssertEqual(p["gps_below_requirement"], .bool(true))
    }

    func testTheDeviceSettingCanOnlyMakeTheRequirementStricter() async throws {
        let (db, c, l) = try await world(collectionData: #"{"gpsAccuracy":{"requiredM":5}}"#)
        let fix = GpsFix(lat: 33.5, lon: -117.2, accuracyM: 4, fixAtMs: 1, elapsedMs: 1)
        let m = try await FormCaptureModel.prepare(setup(c, l, fix: fix), db: db, engine: try engine(), userRequiredM: { 3 })
        m.controller.answer("name", .string("x"), raw: "x")
        _ = await m.submit()
        let row = try await db.queuedRows(collectionId: "c1")[0]
        guard case .object(let p)? = JSONValue.parse(row.propertiesJson ?? "") else { return XCTFail("properties") }
        XCTAssertEqual(p["gps_below_requirement"], .bool(true), "4 m is over the stricter 3 m")
    }

    func testADraftComesBackWithItsAnswersAndWarnsWhenTheSchemaMovedOn() async throws {
        let (db, c, l) = try await world()
        let first = try await FormCaptureModel.prepare(setup(c, l), db: db, engine: try engine())
        first.controller.answer("name", .string("kept"), raw: "kept")
        await first.leave()
        let draft = try await db.draft(id: "feat-1")
        XCTAssertNotNil(draft)
        var newer = l
        newer.schemaHash = "h2"
        let again = try await FormCaptureModel.prepare(setup(c, newer), db: db, engine: try engine(), draft: draft)
        XCTAssertEqual(again.controller.snapshot.response["name"], .string("kept"))
        XCTAssertTrue(again.driftWarning)
        again.dismissDrift()
        XCTAssertFalse(again.driftWarning)
    }

    func testAnotherAccountsDraftIsNotResumed() async throws {
        let (db, c, l) = try await world()
        let foreign = DraftRecord(id: "feat-1", collectionId: "c1", formId: "f1", layerKey: "pts", dataLayerId: "dl",
                                  responseJson: #"{"name":"theirs"}"#, updatedAt: "t", ownerUserId: "someone-else", portal: scope.portal,
                                  geometryJson: nil, gpsFixJson: nil)
        let m = try await FormCaptureModel.prepare(setup(c, l), db: db, engine: try engine(), draft: foreign)
        XCTAssertNil(m.controller.snapshot.response["name"])
    }

    func testDiscardingDeletesTheDraft() async throws {
        let (db, c, l) = try await world()
        let m = try await FormCaptureModel.prepare(setup(c, l), db: db, engine: try engine())
        await m.discard()
        let draft = try await db.draft(id: "feat-1")
        XCTAssertNil(draft)
    }

    func testALayerWithNoBoundFormGetsTheOneTheEngineDerivesFromItsFields() async throws {
        let (db, c, l) = try await world()
        var unbound = l
        unbound.boundFormItemId = nil
        unbound.fieldsJson = #"[{"name":"note","type":"text","alias":"Note"}]"#
        let m = try await FormCaptureModel.prepare(setup(c, unbound), db: db, engine: try engine())
        XCTAssertTrue(m.controller.ready)
        XCTAssertNotNil(m.controller.model.find("note"))
    }

    func testAFormThatNeedsANewerEngineIsBlocked() async throws {
        let (db, c, l) = try await world()
        try await db.upsert(FormRecord(id: "f1", schemaJson: formText, requiredEngineVersion: 99, cachedAt: "t"))
        let m = try await FormCaptureModel.prepare(setup(c, l), db: db, engine: try engine())
        XCTAssertFalse(m.controller.ready)
        XCTAssertNotNil(m.controller.blocked)
    }
}
