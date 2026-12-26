// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// A recording that finishes after its form was left (Android `LateClipsTest`).
@MainActor
final class LateClipTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")

    private func answers(_ json: String) -> JSONObject { JSONValue.parse(json)?.objectValue ?? [:] }

    private func draft(_ json: String) -> DraftRecord {
        DraftRecord(id: "g1", collectionId: "c", formId: "f", layerKey: "pts", dataLayerId: "dl", responseJson: json,
                    updatedAt: "2026-12-25T10:00:00Z", ownerUserId: scope.userId, portal: scope.portal, geometryJson: nil, gpsFixJson: nil)
    }

    private func place(_ db: FieldDatabase, path: String = "memo", counts: [String: Int] = [:], id: String = "clip") async throws -> FieldDatabase.ClipPlace {
        try await db.addClipToStored(scope: scope, collectionId: "c", dataLayerId: "dl", layerKey: "pts", globalId: "g1", path: path, counts: counts, blobId: id)
    }

    private func add(_ db: FieldDatabase, path: String = "memo", counts: [String: Int] = [:], id: String = "clip") async throws -> Bool {
        try await place(db, path: path, counts: counts, id: id) == .added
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

    func testADraftThatCannotBeReadIsNotNowhereToPutIt() async throws {
        let db = try FieldDatabase()
        try await db.saveDraft(draft("not json"))
        let placed = try await place(db)
        XCTAssertEqual(placed, .keep, "the record exists: the recording must not be thrown away")
    }

    func testADraftThatIsNotAnObjectIsNotNowhereToPutItEither() async throws {
        let db = try FieldDatabase()
        try await db.saveDraft(draft("[]"))
        let placed = try await place(db)
        XCTAssertEqual(placed, .keep)
        let stored = try await db.draft(id: "g1")
        XCTAssertEqual(stored?.responseJson, "[]")
    }

    func testAnEntryThatChangedIsNowhereToPutIt() async throws {
        let db = try FieldDatabase()
        try await db.saveDraft(draft(#"{"visits":[{"note":"a"}]}"#))
        let placed = try await place(db, path: "visits[0].memo", counts: ["visits": 2])
        XCTAssertEqual(placed, .nowhere)
    }

    // MARK: with a form model

    private let formText = """
    {"schemaVersion":1,"id":"f1","title":"T","questions":[
      {"id":"name","type":"text","label":"Name"},
      {"id":"memo","type":"audio","label":"Memo"}]}
    """

    private func open(_ db: FieldDatabase) async throws -> (FormCaptureModel, PhotoSupport) {
        let collection = CollectionRecord(id: "c1", title: "C", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: scope.userId, portal: scope.portal)
        let layer = LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                fieldsJson: "[]", schemaHash: "h1", editingPolicy: "open", addable: true, boundFormItemId: "f1")
        try await db.upsert(collection)
        try await db.upsert(layer)
        try await db.upsert(FormRecord(id: "f1", schemaJson: formText, requiredEngineVersion: nil, cachedAt: "t"))
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("late-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let store = BlobStore(supportDir: dir, db: db)
        let setup = FormCaptureSetup(collection: collection, layer: layer, scope: scope, featureId: "g1",
                                     geometry: Geometries.geoJSON(.point, [LatLon(lat: 33.5, lon: -117.2)]), fix: nil)
        let m = try await FormCaptureModel.prepare(setup, db: db, engine: try FieldEngine.load(from: Bundle(for: FieldEngine.self)), blobs: store)
        let support = try XCTUnwrap(m.photos)
        support.environment.currentScope = { self.scope }
        support.formIsOpen = { [weak m] in m?.isOpen ?? false }
        OpenRecords.shared.register(m.openKey, m)
        return (m, support)
    }

    private func clip(_ support: PhotoSupport) async throws -> (String, BlobFacts) {
        let added = try await support.addFile(questionKey: "memo", data: Data([1, 2, 3]), fileName: "a.m4a", mimeType: "audio/mp4")
        return (added.record.id, added.facts)
    }

    func testAReopenedFormTakesTheClipIntoItsOwnAnswersNotTheStoredDraft() async throws {
        let db = try FieldDatabase()
        let (m, support) = try await open(db)
        let (id, facts) = try await clip(support)
        // The recording was started in an earlier form of this record, which is gone: this one is open now.
        let added = await support.addLateClip(id, facts: facts, path: "memo", counts: [:])
        XCTAssertTrue(added)
        XCTAssertEqual(AnswerCodec.toBlobIds(ResponsePath.get(m.controller.snapshot.response, "memo")), [id])
        let stored = try await db.draft(id: "g1")
        XCTAssertFalse(stored?.responseJson.contains(id) ?? false, "not into the draft behind the open form, where its next save would overwrite it")
    }

    func testAClipThatEndsAfterTheFormClosedGoesToTheStoredDraft() async throws {
        let db = try FieldDatabase()
        let (m, support) = try await open(db)
        let (id, facts) = try await clip(support)
        await m.leave()
        XCTAssertFalse(m.isOpen)
        let added = await support.addLateClip(id, facts: facts, path: "memo", counts: [:])
        XCTAssertTrue(added)
        let stored = try await db.draft(id: "g1")
        XCTAssertTrue(stored?.responseJson.contains(id) ?? false)
    }

    func testLeavingWaitsForAClipStillBeingSaved() async throws {
        let db = try FieldDatabase()
        let (m, _) = try await open(db)
        OpenRecords.shared.clipStarted(m.openKey)
        var ended = false
        Task { try? await Task.sleep(nanoseconds: 300_000_000); ended = true; OpenRecords.shared.clipEnded(m.openKey) }
        await m.leave()
        XCTAssertTrue(ended, "leave waits for the clip, so it arrives in an open form")
    }

    func testAClipWithNowhereToGoIsRemovedAndTheUserToldButAnUnreadableDraftKeepsIt() async throws {
        let db = try FieldDatabase()
        let (m, support) = try await open(db)
        let (id, facts) = try await clip(support)
        await m.leave()
        // The record is gone (sent or discarded).
        try await db.deleteDraft(id: "g1")
        let added = await support.addLateClip(id, facts: facts, path: "memo", counts: [:])
        XCTAssertFalse(added)
        let gone = try await db.blob(id: id)
        XCTAssertNil(gone)

        let (id2, facts2) = try await clip(support)
        // A draft of this very record (the form in this test lives in collection c1) that cannot be read.
        var broken = draft("not json")
        broken.collectionId = "c1"
        try await db.saveDraft(broken)
        let kept = await support.addLateClip(id2, facts: facts2, path: "memo", counts: [:])
        XCTAssertFalse(kept)
        let still = try await db.blob(id: id2)
        XCTAssertNotNil(still, "an unreadable draft is not proof the record is gone")
    }

    func testAnUnreadableKeptEditKeepsTheClip() async throws {
        let db = try FieldDatabase()
        let (m, support) = try await open(db)
        let (id, facts) = try await clip(support)
        await m.leave()
        try await db.deleteDraft(id: "g1")
        let key = EditDraft.key(scope: scope, collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "g1")
        try await db.upsert(FormRecord(id: key, schemaJson: "not json", requiredEngineVersion: nil, cachedAt: "t"))
        let added = await support.addLateClip(id, facts: facts, path: "memo", counts: [:])
        XCTAssertFalse(added)
        let still = try await db.blob(id: id)
        XCTAssertNotNil(still, "an unreadable kept edit is not proof the record is gone")
        let row = try await db.form(id: key)
        XCTAssertEqual(row?.schemaJson, "not json")
    }

    func testLeavingSaysSavingWhileItWaitsForAClip() async throws {
        let db = try FieldDatabase()
        let (m, _) = try await open(db)
        OpenRecords.shared.clipStarted(m.openKey)
        let leaving = Task { await m.leave() }
        try await Task.sleep(nanoseconds: 150_000_000)
        XCTAssertEqual(m.message, String(localized: "photo_saving"))
        OpenRecords.shared.clipEnded(m.openKey)
        await leaving.value
        XCTAssertNotEqual(m.message, String(localized: "photo_saving"))
    }

    func testAClipThatArrivesWhileTheFormIsClosingWaitsForItsLastWrite() async throws {
        let db = try FieldDatabase()
        let (m, support) = try await open(db)
        let (id, facts) = try await clip(support)
        OpenRecords.shared.clipStarted(m.openKey)
        // The form is waiting for a different clip when this one ends: it is still open, so it takes this one itself.
        let leaving = Task { await m.leave() }
        try await Task.sleep(nanoseconds: 100_000_000)
        let added = await support.addLateClip(id, facts: facts, path: "memo", counts: [:])
        XCTAssertTrue(added)
        OpenRecords.shared.clipEnded(m.openKey)
        await leaving.value
        // And the draft written on the way out holds it.
        let stored = try await db.draft(id: "g1")
        XCTAssertTrue(stored?.responseJson.contains(id) ?? false)
    }

    func testAReadyFormThatDoesNotTakeAClipSaysSoAndRemovesNoFile() async throws {
        let db = try FieldDatabase()
        let (m, support) = try await open(db)
        let (id, facts) = try await clip(support)
        // The entry count differs: this is another entry now.
        let result = await m.takeLateClipWhenReady(path: "memo", blobId: id, facts: facts, counts: ["visits": 9])
        XCTAssertEqual(result, .refused, "a ready form that does not take it says so")
        let still = try await db.blob(id: id)
        XCTAssertNotNil(still, "the form never removes a file itself")
    }

    // MARK: leaving when the draft cannot be written

    private func failDraftWrites(_ db: FieldDatabase) async throws {
        try await db.queue.write { d in
            try d.execute(sql: "CREATE TRIGGER no_insert BEFORE INSERT ON draft BEGIN SELECT RAISE(ABORT, 'full'); END")
            try d.execute(sql: "CREATE TRIGGER no_update BEFORE UPDATE ON draft BEGIN SELECT RAISE(ABORT, 'full'); END")
        }
    }

    private func allowDraftWrites(_ db: FieldDatabase) async throws {
        try await db.queue.write { d in
            try d.execute(sql: "DROP TRIGGER IF EXISTS no_insert")
            try d.execute(sql: "DROP TRIGGER IF EXISTS no_update")
        }
    }

    func testALeaveWhoseDraftCannotBeWrittenFailsAndTypingAfterStayIsStillSaved() async throws {
        let db = try FieldDatabase()
        let (m, _) = try await open(db)
        try await failDraftWrites(db)
        m.controller.answer("name", .string("first"))
        let left = await m.saveBeforeLeaving()
        XCTAssertFalse(left, "the form must not close when the draft was not written")
        XCTAssertTrue(m.leaveFailed)

        // Stay: the disk works again, and what is typed from now on is written as before.
        m.clearLeaveFailed()
        try await allowDraftWrites(db)
        m.controller.answer("name", .string("second"))
        try await Task.sleep(nanoseconds: 900_000_000)
        let stored = try await db.draft(id: "g1")
        let json = JSONValue.parse(stored?.responseJson ?? "")?.objectValue ?? [:]
        XCTAssertEqual(json["name"], .string("second"))

        // And leaving now works.
        let leftAgain = await m.saveBeforeLeaving()
        XCTAssertTrue(leftAgain)
        XCTAssertFalse(m.leaveFailed)
    }
}
