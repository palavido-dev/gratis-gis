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

    func testACheckThatOnlyWarnsIsShownOnceThenTheSameRecordGoesThrough() async throws {
        let (db, c, l) = try await world()
        let rule = try XCTUnwrap(JSONValue.parse(#"[{"id":"w","kind":"constraint","trigger":"both","severity":"warn","expression":"1 = 2","message":"Looks odd."}]"#))
        try await LayerRules.store(db: db, collectionId: "c1", read: [LayerRules.layerKey("dl", "pts"): rule])
        let m = try await FormCaptureModel.prepare(setup(c, l), db: db, engine: try engine())
        m.controller.answer("name", .string("Pool A"), raw: "Pool A")
        let first = await m.submit()
        XCTAssertFalse(first)
        XCTAssertTrue(m.message?.hasPrefix("Looks odd.") ?? false)
        var queued = try await db.queuedRows(collectionId: "c1")
        XCTAssertTrue(queued.isEmpty)
        let second = await m.submit()
        XCTAssertTrue(second)
        queued = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(queued.count, 1)
    }

    func testARelatedRecordIsQueuedForItsParentWithNoShape() async throws {
        let (db, c, l) = try await world()
        var s = FormCaptureSetup(collection: c, layer: l, scope: scope, featureId: "visit-1", geometry: nil, fix: nil)
        s.relatedTo = RelatedParent(fkColumn: "site_gid", parentId: "p-1", title: "SW-03 Outfall", parentLayerId: "dl/sites")
        let m = try await FormCaptureModel.prepare(s, db: db, engine: try engine())
        m.controller.answer("name", .string("Visit"), raw: "Visit")
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows.count, 1)
        XCTAssertNil(rows[0].geometryJson)
        let props = try XCTUnwrap(JSONValue.parse(rows[0].propertiesJson ?? "")?.objectValue)
        XCTAssertEqual(props["site_gid"]?.stringValue, "p-1")
        XCTAssertEqual(props["name"]?.stringValue, "Visit")
    }

    func testARelatedDraftRemembersItsParent() async throws {
        let (db, c, l) = try await world()
        var s = FormCaptureSetup(collection: c, layer: l, scope: scope, featureId: "visit-2", geometry: nil, fix: nil)
        s.relatedTo = RelatedParent(fkColumn: "site_gid", parentId: "p-1", title: "SW-03", parentLayerId: "dl/sites")
        let m = try await FormCaptureModel.prepare(s, db: db, engine: try engine())
        m.controller.answer("name", .string("Half done"), raw: "Half done")
        await m.persist()
        let saved = try await db.draft(id: "visit-2")
        let draft = try XCTUnwrap(saved)
        var again = FormCaptureSetup(collection: c, layer: l, scope: scope, featureId: "visit-2", geometry: nil, fix: nil)
        again.relatedTo = nil
        let resumed = try await FormCaptureModel.prepare(again, db: db, engine: try engine(), draft: draft)
        XCTAssertEqual(resumed.setup.relatedTo?.parentId, "p-1")
        XCTAssertEqual(resumed.controller.snapshot.response["name"]?.stringValue, "Half done")
        XCTAssertNil(resumed.controller.snapshot.response[RelatedParent.key])
    }

    private func editSetup(_ c: CollectionRecord, _ l: LayerRecord, original: String, base: String? = "obs-1") -> FormCaptureSetup {
        var s = FormCaptureSetup(collection: c, layer: l, scope: scope, featureId: "feat-1", geometry: nil, fix: nil)
        s.editing = FormEditContext(original: JSONValue.parse(original)?.objectValue ?? [:], baseObservationId: base)
        return s
    }

    func testEditingQueuesAnUpdateWithOnlyWhatChangedAndKeepsNoDraft() async throws {
        let (db, c, l) = try await world()
        let m = try await FormCaptureModel.prepare(editSetup(c, l, original: #"{"name":"Pool A","depth":3}"#), db: db, engine: try engine())
        XCTAssertEqual(m.controller.snapshot.response["name"]?.stringValue, "Pool A", "the form opens with the record's answers")
        let draft = try await db.draft(id: "feat-1")
        XCTAssertNil(draft, "an edit keeps no draft")
        m.controller.answer("name", .string("Pool B"), raw: "Pool B")
        let ok = await m.submit()
        XCTAssertTrue(ok)
        XCTAssertTrue(m.submitted)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows.count, 1)
        XCTAssertEqual(rows[0].op, "update")
        XCTAssertEqual(rows[0].baseObservationId, "obs-1")
        let props = try XCTUnwrap(JSONValue.parse(rows[0].propertiesJson ?? "")?.objectValue)
        XCTAssertEqual(props["name"]?.stringValue, "Pool B")
        XCTAssertNil(props["depth"], "an answer that did not change is not sent")
        XCTAssertNil(rows[0].geometryJson)
    }

    func testEditingAndClearingAnAnswerSendsAnExplicitNull() async throws {
        let (db, c, l) = try await world()
        let m = try await FormCaptureModel.prepare(editSetup(c, l, original: #"{"name":"Pool A","depth":3}"#), db: db, engine: try engine())
        m.controller.answer("depth", nil)
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let rows = try await db.queuedRows(collectionId: "c1")
        let props = try XCTUnwrap(JSONValue.parse(rows[0].propertiesJson ?? "")?.objectValue)
        XCTAssertEqual(props["depth"], JSONValue.null)
    }

    func testAnEditThatChangesNothingQueuesNothing() async throws {
        let (db, c, l) = try await world()
        let m = try await FormCaptureModel.prepare(editSetup(c, l, original: #"{"name":"Pool A"}"#), db: db, engine: try engine())
        let ok = await m.submit()
        XCTAssertFalse(ok)
        XCTAssertNotNil(m.message)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertTrue(rows.isEmpty)
    }

    func testAPlacedShapeSurvivesAFormThatCannotOpen() async throws {
        let (db, c, l) = try await world()
        var unbound = l
        unbound.boundFormItemId = "gone"
        do {
            _ = try await FormCaptureModel.prepare(setup(c, unbound), db: db, engine: try engine())
            XCTFail("the form is not on the device")
        } catch {}
        let kept = try await db.draft(id: "feat-1")
        XCTAssertNotNil(kept?.geometryJson, "the walked shape is still there to resume")
        XCTAssertEqual(kept?.ownerUserId, "u1")
    }

    func testAFixSurvivesBeingSavedWithADraft() throws {
        let fix = GpsFix(lat: 33.5, lon: -117.2, accuracyM: 4, altitudeM: 10, fixAtMs: 1_700_000_000_000, elapsedMs: 5)
        let back = try XCTUnwrap(GpsFix(engineJSON: fix.engineJSON))
        XCTAssertEqual(back.lat, 33.5)
        XCTAssertEqual(back.accuracyM, 4)
        XCTAssertEqual(back.altitudeM, 10)
        XCTAssertEqual(back.fixAtMs, 1_700_000_000_000)
    }

    func testAQueuedInsertDrawsOnTheMap() throws {
        let row = QueueRecord(id: "q", collectionId: "c1", op: "insert", dataLayerId: "dl", layerKey: "pts", globalId: "feat-1",
                              geometryJson: Geometries.geoJSON(.point, [LatLon(lat: 1, lon: 2)])?.jsonString, propertiesJson: #"{"name":"A"}"#,
                              queuedAt: "t", schemaHash: "h", syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil,
                              ownerUserId: "u1", baseObservationId: nil, conflictCurrentJson: nil, portal: "p", mayHaveReachedServer: false)
        let text = try XCTUnwrap(MapRepository.pendingFeature(row))
        let feature = try XCTUnwrap(JSONValue.parse(text))
        XCTAssertEqual(feature["type"]?.stringValue, "Feature")
        XCTAssertEqual(feature["id"]?.stringValue, "feat-1")
        XCTAssertEqual(feature["properties"]?["name"]?.stringValue, "A")
        XCTAssertEqual(feature["properties"]?["_global_id"]?.stringValue, "feat-1")
        let plain = try XCTUnwrap(JSONValue.parse(MapRepository.withGlobalId(#"{"type":"Feature","properties":{"a":1}}"#, "g9")))
        XCTAssertEqual(plain["properties"]?["_global_id"]?.stringValue, "g9")
        XCTAssertEqual(plain["properties"]?["a"]?.intValue, 1)
        XCTAssertEqual(MapRepository.withGlobalId(#"{"properties":{"_global_id":"x"}}"#, "g9"), #"{"properties":{"_global_id":"x"}}"#)
        var noShape = row
        noShape.geometryJson = nil
        XCTAssertNil(MapRepository.pendingFeature(noShape))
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

/// Reopening a draft from the sheet: the form opens after the sheet has left, once, and only if a draft was picked.
final class ReopenDraftTests: XCTestCase {
    func testThePickWaitsForTheSheetToLeaveAndOpensOnce() {
        var flow = SheetThenCover()
        flow.request("d1")
        XCTAssertEqual(flow.sheetDismissed(), "d1")
        XCTAssertNil(flow.sheetDismissed())
    }

    func testClosingTheSheetWithoutAPickOpensNothing() {
        var flow = SheetThenCover()
        XCTAssertNil(flow.sheetDismissed())
    }
}
