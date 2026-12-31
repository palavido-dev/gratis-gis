// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

private final class EntryAPI: FeatureWriteAPI {
    var failInserts = 0
    private(set) var presigns = 0
    private(set) var sentProperties: [JSONValue] = []
    private(set) var patched: [JSONValue] = []

    func insertFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String,
                       geometry: JSONValue?, properties: JSONValue) async throws {
        if failInserts > 0 {
            failInserts -= 1
            throw URLError(.networkConnectionLost)
        }
        sentProperties.append(properties)
    }
    func patchFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String, properties: JSONValue,
                      geometry: JSONValue?, baseObservationId: String?, checkOnly: Bool) async throws -> Data? {
        if !checkOnly { patched.append(properties) }
        return nil
    }
    /// What the portal answers for the record: no feature by default. `lookupFails` makes the portal unreachable.
    var live = #"{"type":"FeatureCollection","features":[]}"#
    var lookupFails = false
    func featuresByEntity(dataLayerId: String, layerKey: String, collectionId: String, globalId: String) async throws -> Data {
        if lookupFails { throw URLError(.notConnectedToInternet) }
        return Data(live.utf8)
    }
    func presignUpload(contentType: String, sizeBytes: Int64) async throws -> PresignedUpload {
        presigns += 1
        return PresignedUpload(uploadUrl: "https://storage.test/put", key: "feature-attachment/k\(presigns).jpg", publicUrl: "https://storage.test/k\(presigns).jpg", maxBytes: nil)
    }
    func putPresigned(uploadUrl: String, data: Data, contentType: String) async throws {}
    func addFormPhotos(dataLayerId: String, layerKey: String, collectionId: String, globalId: String, answers: JSONValue) async throws -> Data? { nil }
}

/// Files taken for the entries of a repeating group, through the drain: a file belongs to the unsent writes whose answer
/// names it (a placeholder), is uploaded once, lands in the entry that names it, and nothing of the rule leaves the phone.
@MainActor
final class EntryFileDrainTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")
    private var tmp: URL!

    override func setUp() async throws {
        tmp = FileManager.default.temporaryDirectory.appendingPathComponent("efd-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
    }

    private func ph(_ id: String) -> String { #"{"pendingFile":"\#(id)"}"# }
    private func entry(_ note: String, _ files: [String] = []) -> String {
        files.isEmpty ? #"{"note":"\#(note)"}"# : #"{"note":"\#(note)","photo":[\#(files.joined(separator: ","))]}"#
    }
    private func record(_ entries: [String]) -> String { #"{"visits":[\#(entries.joined(separator: ","))]}"# }

    /// A phone holding one file per key (captured at that answer path) and one queued write, whose answer `properties`
    /// builds from the files' ids.
    private func world(keys: [String], op: String = "insert", _ properties: ([String]) -> String)
        async throws -> (FieldDatabase, BlobStore, [BlobRecord]) {
        let db = try FieldDatabase()
        try await db.upsert(CollectionRecord(id: "c1", title: "C", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: scope.userId, portal: scope.portal))
        try await db.upsert(LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                        fieldsJson: "[]", schemaHash: "h1", editingPolicy: "open", addable: true, boundFormItemId: "f1"))
        let access = CollectionFieldAccess(layers: [LayerFieldAccess(dataLayerId: "dl", layerKey: "pts", canAdd: true, canEdit: true, canDelete: false, editRows: "own")],
                                           photosAfterRecord: true)
        try await db.upsert(FormRecord(id: CollectionFieldAccess.key("c1"), schemaJson: access.encoded, requiredEngineVersion: nil, cachedAt: "t"))
        let store = BlobStore(supportDir: tmp, db: db)
        var saved: [BlobRecord] = []
        for (i, key) in keys.enumerated() {
            saved.append(try await store.save(BlobRecord(id: UUID().uuidString, collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1",
                                                         fieldKey: key, fileName: "shot\(i).jpg", mimeType: "image/jpeg", sizeBytes: 3,
                                                         capturedAt: "2026-12-19T09:0\(i):00.000Z", ownerUserId: "u1", portal: scope.portal,
                                                         state: BlobStates.pending), data: Data([1, 2, 3])))
        }
        try await addRow(db, id: "q1", op: op, properties: properties(saved.map(\.id)), at: "2026-12-19T10:00:00.000Z")
        return (db, store, saved)
    }

    private func addRow(_ db: FieldDatabase, id: String, op: String, properties: String, at: String) async throws {
        try await db.saveQueueRow(QueueRecord(
            id: id, collectionId: "c1", op: op, dataLayerId: "dl", layerKey: "pts", globalId: "f1",
            geometryJson: #"{"type":"Point","coordinates":[1,2]}"#, propertiesJson: properties, queuedAt: at,
            schemaHash: "h", syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: "u1",
            baseObservationId: nil, conflictCurrentJson: nil, portal: scope.portal, mayHaveReachedServer: false))
    }

    private func drain(_ db: FieldDatabase, _ store: BlobStore, _ api: EntryAPI) async throws -> SyncResult {
        try await queueDrain(db, store, api).drain(collectionId: "c1", scope: scope, manual: true)
    }

    private func queueDrain(_ db: FieldDatabase, _ store: BlobStore, _ api: EntryAPI) throws -> QueueDrain {
        QueueDrain(db: db, engine: FieldEngineDrain(engine: try FieldEngine.load(from: Bundle(for: FieldEngine.self))), api: api, blobs: store)
    }

    private func visits(_ api: EntryAPI) -> [JSONValue] {
        guard case .array(let list)? = api.sentProperties.last?["visits"] else { return [] }
        return list
    }

    private func patchedVisits(_ api: EntryAPI) -> [JSONValue] {
        guard case .array(let list)? = api.patched.last?["visits"] else { return [] }
        return list
    }

    private func count(_ v: JSONValue?) -> Int { if case .array(let a)? = v { return a.count } else { return 0 } }

    private let stored = #"{"name":"old.jpg","mimeType":"image/jpeg","sizeBytes":9,"url":"https://storage.test/old.jpg","key":"feature-attachment/old.jpg"}"#

    func testAFileNamedInAnEntryGoesIntoThatEntryAndNothingOfTheRuleLeavesThePhone() async throws {
        let (db, store, files) = try await world(keys: ["visits[1].photo", "visits[2].photo"]) { ids in
            self.record([self.entry("one"), self.entry("two", [self.ph(ids[0])]), self.entry("three", [self.ph(ids[1])])])
        }
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertFalse(api.sentProperties.last?.jsonString.contains("pendingFile") ?? true)
        let v = visits(api)
        XCTAssertEqual(v.count, 3)
        XCTAssertNil(v[0]["photo"])
        XCTAssertEqual(v[1]["note"], .string("two"))
        XCTAssertEqual(count(v[1]["photo"]), 1)
        XCTAssertEqual(count(v[2]["photo"]), 1)
        for f in files { let left = try await db.blob(id: f.id); XCTAssertNil(left, "deleted once the record landed") }
    }

    func testARecordThatFailedAfterTheUploadsLandsTheSameFilesOnRetryWithoutSendingTheBytesAgain() async throws {
        let (db, store, files) = try await world(keys: ["visits[1].photo", "visits[2].photo"]) { ids in
            self.record([self.entry("one"), self.entry("two", [self.ph(ids[0])]), self.entry("three", [self.ph(ids[1])])])
        }
        let api = EntryAPI()
        api.failInserts = 1
        let first = try await drain(db, store, api)
        XCTAssertEqual(first.synced, 0)
        XCTAssertEqual(api.presigns, 2)
        for f in files { let kept = try await db.blob(id: f.id); XCTAssertNotNil(kept, "the files wait for the retry") }
        // A new drain, as after the app is reopened.
        let second = try await drain(db, store, api)
        XCTAssertEqual(second.synced, 1)
        XCTAssertEqual(api.presigns, 2, "the bytes were not sent again")
        let v = visits(api)
        XCTAssertNil(v[0]["photo"])
        XCTAssertEqual(count(v[1]["photo"]), 1)
        XCTAssertEqual(count(v[2]["photo"]), 1)
    }

    func testAWriteThatNamesAFileThePhoneNoLongerHasIsNotSentAndFailsWhereThePersonSeesIt() async throws {
        let (db, store, _) = try await world(keys: []) { _ in self.record([self.entry("one", [self.ph("no-such-file")])]) }
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 0)
        XCTAssertTrue(api.sentProperties.isEmpty, "nothing was sent without the photo")
        let row = try await db.queuedRows(scope: scope).first!
        XCTAssertEqual(row.syncStatus, "failed")
        XCTAssertTrue(row.failureJson?.contains("missing on this phone") ?? false)
    }

    func testAFileAddedToAnEntryOfAnEditGoesAfterWhatTheEntryHolds() async throws {
        let (db, store, files) = try await world(keys: ["visits[0].photo"], op: "update") { ids in
            self.record([self.entry("one", [self.stored, self.ph(ids[0])]), self.entry("two")])
        }
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertFalse(api.patched.last?.jsonString.contains("pendingFile") ?? true)
        let v = patchedVisits(api)
        guard case .array(let photos)? = v[0]["photo"] else { return XCTFail("entry one has files") }
        XCTAssertEqual(photos.count, 2)
        XCTAssertEqual(photos[0]["key"], .string("feature-attachment/old.jpg"), "what the entry held comes first")
        XCTAssertNil(v[1]["photo"])
        let left = try await db.blob(id: files[0].id)
        XCTAssertNil(left)
    }

    func testAStoredFileThePersonTookOffStaysOffWhenANewOneIsAdded() async throws {
        let (db, store, _) = try await world(keys: ["visits[0].photo"], op: "update") { ids in self.record([self.entry("one", [self.ph(ids[0])])]) }
        let api = EntryAPI()
        _ = try await drain(db, store, api)
        guard case .array(let photos)? = patchedVisits(api)[0]["photo"] else { return XCTFail("entry one has its file") }
        XCTAssertEqual(photos.count, 1)
        XCTAssertNotEqual(photos[0]["key"], .string("feature-attachment/old.jpg"))
    }

    func testAnEntryFileThatOnlyFailedOnABadConnectionIsRetriedAndSent() async throws {
        let (db, store, files) = try await world(keys: ["visits[0].photo"], op: "update") { ids in self.record([self.entry("one", [self.ph(ids[0])])]) }
        try await db.settleBlob(id: files[0].id, state: BlobStates.failed, retryCount: 1,
                                failureJson: #"{"code":"sync.unexpected","params":{"error":"timeout"}}"#, attemptAt: nil)
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(count(patchedVisits(api)[0]["photo"]), 1)
        let gone = try await db.blob(id: files[0].id)
        XCTAssertNil(gone)
    }

    func testAFileWithNoPlaceLeftIsNeverRetriedOrThrownAway() async throws {
        let (db, store, files) = try await world(keys: ["visits[0].photo"], op: "update") { _ in self.record([self.entry("one")]) }
        try await db.settleBlob(id: files[0].id, state: BlobStates.failed, retryCount: 1, failureJson: #"{"code":"sync.entryGone"}"#, attemptAt: nil)
        let api = EntryAPI()
        _ = try await drain(db, store, api)
        _ = try await drain(db, store, api)
        XCTAssertEqual(api.presigns, 0)
        let kept = try await db.blob(id: files[0].id)
        XCTAssertTrue(OutboxViewModel.isStranded(kept!))
    }

    // MARK: offline orders with more than one unsent write of the same record

    func testASecondOfflineEditThatAddsAnEntryWithAPhotoKeepsItsPhotoWhenTheFirstEditSendsFirst() async throws {
        let (db, store, files) = try await world(keys: ["visits[1].photo"], op: "update") { _ in self.record([self.entry("one")]) }
        try await addRow(db, id: "q2", op: "update", properties: record([entry("one"), entry("two", [ph(files[0].id)])]), at: "2026-12-19T11:00:00.000Z")
        let api = EntryAPI()
        // One write of a record goes per pass, so the second edit goes in the next one.
        let first = try await drain(db, store, api)
        let second = try await drain(db, store, api)
        XCTAssertEqual(first.synced + second.synced, 2)
        XCTAssertFalse(api.patched.first?.jsonString.contains("storage.test") ?? true, "the first edit does not carry the second edit's photo")
        XCTAssertTrue(api.patched.last?.jsonString.contains("storage.test") ?? false, "the second edit carries it")
        let left = try await db.blob(id: files[0].id)
        XCTAssertNil(left)
    }

    func testAnEditThatAddsAnEntryWithAPhotoToAnUnsentNewRecordKeepsItsPhotoForTheEdit() async throws {
        let (db, store, files) = try await world(keys: ["visits[1].photo"], op: "insert") { _ in self.record([self.entry("one")]) }
        try await addRow(db, id: "q2", op: "update", properties: record([entry("one"), entry("two", [ph(files[0].id)])]), at: "2026-12-19T11:00:00.000Z")
        let api = EntryAPI()
        _ = try await drain(db, store, api)
        _ = try await drain(db, store, api)
        XCTAssertFalse(api.sentProperties.last?.jsonString.contains("storage.test") ?? false, "the insert does not take the edit's photo")
        XCTAssertTrue(api.patched.last?.jsonString.contains("storage.test") ?? false, "the edit's photo went with the edit")
        let left = try await db.blob(id: files[0].id)
        XCTAssertNil(left)
    }

    func testAFileHeldForAnEditStillOpenOnScreenIsLeftAloneWhenTheEarlierEditSends() async throws {
        let (db, store, files) = try await world(keys: ["visits[1].photo"], op: "update") { _ in self.record([self.entry("one")]) }
        try await db.setBlobState(id: files[0].id, state: BlobStates.held)
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
        let held = try await db.blob(id: files[0].id)
        XCTAssertEqual(held?.state, BlobStates.held)
    }

    func testKeepingMineOnAConflictedFirstEditPutsTheFileInItAndTheWaitingEditGetsTheDescriptor() async throws {
        let (db, store, files) = try await world(keys: ["visits[1].photo"], op: "update") { ids in
            self.record([self.entry("one"), self.entry("two", [self.ph(ids[0])])])
        }
        let mine = record([entry("one"), entry("two", [ph(files[0].id)])])
        try await addRow(db, id: "q2", op: "update", properties: mine, at: "2026-12-19T11:00:00.000Z")
        let first = try await db.queuedRows(scope: scope).first { $0.id == "q1" }!
        let api = EntryAPI()
        let plan = ConflictReapplyPlan.patch(featureId: "f1", properties: JSONValue.parse(mine)!, geometry: nil, baseObservationId: "obs")
        _ = try await queueDrain(db, store, api).reapply(first, plan: plan, scope: scope)
        XCTAssertTrue(api.patched.last?.jsonString.contains("storage.test") ?? false, "the first edit carries the file")
        let gone = try await db.blob(id: files[0].id)
        XCTAssertNil(gone, "it is on the server now")
        let waiting = try await db.queuedRows(scope: scope).first { $0.id == "q2" }!
        XCTAssertFalse(waiting.propertiesJson?.contains("pendingFile") ?? true, "the waiting edit no longer names a file")
        XCTAssertTrue(waiting.propertiesJson?.contains("storage.test") ?? false, "it holds the descriptor instead")
        let uploads = api.presigns
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(api.presigns, uploads, "no second upload")
    }

    func testKeepingTheServersVersionLeavesTheFileForTheWaitingEditAndNeverLosesIt() async throws {
        let (db, store, files) = try await world(keys: ["visits[1].photo"], op: "update") { ids in
            self.record([self.entry("one"), self.entry("two", [self.ph(ids[0])])])
        }
        let mine = record([entry("one"), entry("two", [ph(files[0].id)])])
        try await addRow(db, id: "q2", op: "update", properties: mine, at: "2026-12-19T11:00:00.000Z")
        let first = try await db.queuedRows(scope: scope).first { $0.id == "q1" }!
        let api = EntryAPI()
        let plan = ConflictReapplyPlan.patch(featureId: "f1", properties: .object(["note": .string("theirs")]), geometry: nil, baseObservationId: "obs")
        _ = try await queueDrain(db, store, api).reapply(first, plan: plan, scope: scope)
        XCTAssertFalse(api.patched.last?.jsonString.contains("pendingFile") ?? true)
        let kept = try await db.blob(id: files[0].id)
        XCTAssertNotNil(kept, "kept for the edit that still names it")
        XCTAssertFalse(OutboxViewModel.isStranded(kept!))
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertTrue(api.patched.last?.jsonString.contains("storage.test") ?? false)
        XCTAssertEqual(api.presigns, 1, "one upload in all")
        let gone = try await db.blob(id: files[0].id)
        XCTAssertNil(gone)
    }

    func testKeepingTheServersVersionWithNoOtherWriteSetsTheFileAsideForThePerson() async throws {
        let (db, store, files) = try await world(keys: ["visits[0].photo"], op: "update") { ids in self.record([self.entry("mine", [self.ph(ids[0])])]) }
        let row = try await db.queuedRows(scope: scope).first!
        let api = EntryAPI()
        let plan = ConflictReapplyPlan.patch(featureId: "f1", properties: .object(["note": .string("theirs")]), geometry: nil, baseObservationId: "obs")
        _ = try await queueDrain(db, store, api).reapply(row, plan: plan, scope: scope)
        _ = try await drain(db, store, api)
        let kept = try await db.blob(id: files[0].id)
        XCTAssertNotNil(kept, "kept on the phone")
        XCTAssertTrue(OutboxViewModel.isStranded(kept!), "the Outbox lists it under what needs the person")
    }

    func testAFileMarkedRemovedIsDeletedBySweepAndNeverSent() async throws {
        let (db, store, files) = try await world(keys: ["visits[0].photo"], op: "update") { _ in self.record([self.entry("one")]) }
        try await db.setBlobState(id: files[0].id, state: BlobStates.removed)
        let api = EntryAPI()
        _ = try await drain(db, store, api)
        let gone = try await db.blob(id: files[0].id)
        XCTAssertNil(gone)
        XCTAssertEqual(api.presigns, 0)
    }

    func testRemovingAFileTakenInThisEditDeletesItButOneAWaitingWriteNamesIsLeftAlone() async throws {
        let (db, store, files) = try await world(keys: ["visits[1].photo", "visits[0].photo"]) { ids in self.record([self.entry("one", [self.ph(ids[1])])]) }
        try await db.setBlobState(id: files[0].id, state: BlobStates.held)
        let support = PhotoSupport(store: store, db: db, scope: scope, collectionId: "c1", dataLayerId: "dl", layerKey: "pts", featureId: "f1")
        await support.removeFiles([files[0].id, files[1].id])
        let mine = try await db.blob(id: files[0].id)
        XCTAssertNil(mine, "a file of this edit goes at once")
        let queued = try await db.blob(id: files[1].id)
        XCTAssertNotNil(queued, "a file a waiting write names stays, so leaving without saving undoes nothing")
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(count(visits(api)[0]["photo"]), 1)
    }

    func testSendingWithoutTheMissingFileTakesOnlyThatPlaceholderOutAndTheRecordGoes() async throws {
        let (db, store, files) = try await world(keys: ["visits[1].photo"]) { ids in
            self.record([self.entry("one", [self.ph("gone")]), self.entry("two", [self.ph(ids[0])])])
        }
        _ = files
        let api = EntryAPI()
        let first = try await drain(db, store, api)
        XCTAssertEqual(first.synced, 0)
        let failed = try await db.queuedRows(scope: scope).first!
        XCTAssertTrue(MissingFile.isMissing(failed.failureJson))
        let changed = await MissingFile.sendWithout(db: db, row: failed, scope: scope)
        XCTAssertTrue(changed)
        let second = try await drain(db, store, api)
        XCTAssertEqual(second.synced, 1)
        let v = visits(api)
        XCTAssertEqual(count(v[0]["photo"]), 0)
        XCTAssertEqual(count(v[1]["photo"]), 1)
    }

    func testDiscardingOneWriteLeavesAnEntryFileAnotherWaitingWriteNames() async throws {
        let (db, store, files) = try await world(keys: ["visits[0].photo", "shot"]) { ids in self.record([self.entry("one", [self.ph(ids[0])])]) }
        await store.deleteAll(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1", keepingEntryFiles: true)
        let entry = try await db.blob(id: files[0].id)
        XCTAssertNotNil(entry, "an entry file a waiting write names must survive a discard of another write")
        let plain = try await db.blob(id: files[1].id)
        XCTAssertNil(plain)
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
    }

    func testAnErrorAnswerFromThePortalIsNotReadAsTheRecordAndStrandsNothing() async throws {
        let (db, store, files) = try await world(keys: ["visits[0].photo"], op: "update") { _ in self.record([self.entry("one")]) }
        try await db.setBlobStorage(id: files[0].id, key: "feature-attachment/wait.jpg", url: "https://storage.test/wait.jpg", at: "2026-12-19T10:00:00.000Z")
        let api = EntryAPI()
        api.lookupFails = true
        _ = try await drain(db, store, api)
        let kept = try await db.blob(id: files[0].id)
        XCTAssertFalse(OutboxViewModel.isStranded(kept!))
    }

    func testWhenPlacingAFileInLaterWritesFailsTheFileStaysAndTheNextPassSendsItOnce() async throws {
        let (db, store, files) = try await world(keys: ["visits[0].photo"], op: "update") { ids in self.record([self.entry("one", [self.ph(ids[0])])]) }
        try await addRow(db, id: "q2", op: "update", properties: record([entry("one", [ph(files[0].id)])]), at: "2026-12-19T10:05:00.000Z")
        // A full disk: the swap of a descriptor into the later write cannot be saved.
        try await db.queue.write { d in
            try d.execute(sql: "CREATE TRIGGER fail_swap BEFORE UPDATE ON queue WHEN NEW.propertiesJson LIKE '%feature-attachment%' BEGIN SELECT RAISE(ABORT, 'disk full'); END")
        }
        let api = EntryAPI()
        let first = try await drain(db, store, api)
        XCTAssertEqual(first.synced, 1)
        let kept = try await db.blob(id: files[0].id)
        XCTAssertNotNil(kept, "the file stays while a later write still names it")
        XCTAssertTrue(FileManager.default.fileExists(atPath: store.url(files[0].id).path))
        let later = try await db.queuedRows(collectionId: "c1").first { $0.id == "q2" }
        XCTAssertTrue(later?.propertiesJson?.contains("pendingFile") ?? false)
        try await db.queue.write { d in try d.execute(sql: "DROP TRIGGER fail_swap") }
        let second = try await drain(db, store, api)
        XCTAssertEqual(second.synced, 1)
        XCTAssertEqual(api.presigns, 1, "no second upload")
        XCTAssertEqual(count(patchedVisits(api)[0]["photo"]), 1)
    }

    func testAFileStaysWhenItsRowCannotBeDeleted() async throws {
        let (db, store, files) = try await world(keys: ["visits[0].photo"], op: "update") { _ in self.record([self.entry("one")]) }
        try await db.queue.write { d in
            try d.execute(sql: "CREATE TRIGGER fail_delete BEFORE DELETE ON blob BEGIN SELECT RAISE(ABORT, 'disk full'); END")
        }
        await store.delete(files[0].id)
        XCTAssertTrue(FileManager.default.fileExists(atPath: store.url(files[0].id).path), "a row left behind must still have its file")
        let row = try await db.blob(id: files[0].id)
        XCTAssertNotNil(row)
    }

    func testTheSweepDoesNothingWhenTheQueueCannotBeRead() async throws {
        let (db, store, files) = try await world(keys: ["visits[0].photo"], op: "update") { _ in self.record([self.entry("one")]) }
        try await db.queue.write { d in try d.execute(sql: "ALTER TABLE queue RENAME TO queue_unreadable") }
        let drain = try queueDrain(db, store, EntryAPI())
        await drain.sweepEntryFiles(collectionId: "c1", scope: scope)
        let after = try await db.blob(id: files[0].id)
        XCTAssertEqual(after?.state, BlobStates.pending, "a queue that cannot be read is not an empty queue")
        XCTAssertTrue(FileManager.default.fileExists(atPath: store.url(files[0].id).path))
    }

    func testARecordGoesWithoutItsQuestionFilesNeverWhenTheFilesCannotBeRead() async throws {
        let (db, store, _) = try await world(keys: ["pics"], op: "insert") { _ in #"{"name":"A"}"# }
        // The list of files is unreadable at the moment the files are gathered: the record must not go without them.
        try await db.queue.write { d in try d.execute(sql: "ALTER TABLE blob RENAME TO blob_unreadable") }
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 0)
        XCTAssertTrue(api.sentProperties.isEmpty, "no record went out without its files")
        let queued = try await db.queuedRows(collectionId: "c1")
        let row = try XCTUnwrap(queued.first)
        XCTAssertFalse(MissingFile.isMissing(row.failureJson), "the person sees the real error, not a missing file")
    }

    func testKeepingMineReadsThePhotosTheRecordHasWhenNothingWasParked() async throws {
        let (db, store, files) = try await world(keys: ["pics"], op: "update") { _ in #"{"name":"B"}"# }
        let row = try await db.queuedRows(scope: scope).first!
        let api = EntryAPI()
        api.live = #"{"features":[{"properties":{"_observation_id":"obs","pics":[{"name":"old.jpg","url":"https://storage.test/old.jpg","key":"old"}]}}]}"#
        let plan = ConflictReapplyPlan.patch(featureId: "f1", properties: .object(["name": .string("B")]), geometry: nil, baseObservationId: "obs")
        _ = try await queueDrain(db, store, api).reapply(row, plan: plan, scope: scope)
        let sent = api.patched.last?.jsonString ?? ""
        XCTAssertTrue(sent.contains("old.jpg"), "the photo the record already had stays")
        XCTAssertTrue(sent.contains("storage.test/k1.jpg"), "the new photo joins it")
        let gone = try await db.blob(id: files[0].id)
        XCTAssertNil(gone, "its file went with the write")
    }

    func testKeepingMineSendsNothingWhenThePhotosChangedOnTheServerSinceThePlan() async throws {
        let (db, store, files) = try await world(keys: ["pics"], op: "update") { _ in #"{"name":"B"}"# }
        let row = try await db.queuedRows(scope: scope).first!
        let api = EntryAPI()
        api.live = #"{"features":[{"properties":{"_observation_id":"newer","pics":[]}}]}"#
        let plan = ConflictReapplyPlan.patch(featureId: "f1", properties: .object(["name": .string("B")]), geometry: nil, baseObservationId: "obs")
        do {
            _ = try await queueDrain(db, store, api).reapply(row, plan: plan, scope: scope)
            XCTFail("a list from another version is not merged")
        } catch {}
        XCTAssertTrue(api.patched.isEmpty)
        let queued = try await db.queuedRows(scope: scope)
        XCTAssertEqual(queued.count, 1)
        let kept = try await db.blob(id: files[0].id)
        XCTAssertNotNil(kept)
    }

    func testAParkedVersionIsUsedOnlyWhenItIsTheVersionTheWriteIsBasedOn() async throws {
        for (parkedVersion, goes) in [("obs", true), ("older", false)] {
            let (db, store, _) = try await world(keys: ["pics"], op: "update") { _ in #"{"name":"B"}"# }
            var row = try await db.queuedRows(scope: scope).first!
            row.conflictCurrentJson = #"{"properties":{"_observation_id":"\#(parkedVersion)","pics":[{"name":"old.jpg","url":"https://storage.test/old.jpg","key":"old"}]}}"#
            let api = EntryAPI()
            api.lookupFails = true
            let plan = ConflictReapplyPlan.patch(featureId: "f1", properties: .object(["name": .string("B")]), geometry: nil, baseObservationId: "obs")
            do {
                _ = try await queueDrain(db, store, api).reapply(row, plan: plan, scope: scope)
                XCTAssertTrue(goes, "a parked version of another version must not be used")
                XCTAssertTrue(api.patched.last?.jsonString.contains("old.jpg") ?? false)
            } catch {
                XCTAssertFalse(goes, "the parked version it is based on is used")
                XCTAssertTrue(api.patched.isEmpty)
            }
        }
    }

    func testKeepingMineWithNothingParkedAndNoReadSendsNothingAndStaysQueued() async throws {
        let (db, store, files) = try await world(keys: ["pics"], op: "update") { _ in #"{"name":"B"}"# }
        let row = try await db.queuedRows(scope: scope).first!
        let api = EntryAPI()
        api.lookupFails = true
        let plan = ConflictReapplyPlan.patch(featureId: "f1", properties: .object(["name": .string("B")]), geometry: nil, baseObservationId: "obs")
        do {
            _ = try await queueDrain(db, store, api).reapply(row, plan: plan, scope: scope)
            XCTFail("nothing may be sent on photos it could not read")
        } catch {
            XCTAssertTrue(error is LiveRecordUnreadable, "the named error, not a server error")
            // What the Outbox shows after the re-apply: the translated sentence, not a system error text.
            XCTAssertEqual(AppModel.describe(error), String(localized: "outbox_reason_live_unreadable"))
        }
        XCTAssertTrue(api.patched.isEmpty, "no write went out")
        let queued = try await db.queuedRows(scope: scope)
        XCTAssertEqual(queued.count, 1, "the row stays queued for the next send")
        let kept = try await db.blob(id: files[0].id)
        XCTAssertNotNil(kept, "the file is still on the phone")
    }

    func testAnEditNeverReplacesPhotosItCouldNotReadFromTheCachedCopy() async throws {
        let (db, store, files) = try await world(keys: ["pics"], op: "update") { _ in #"{"name":"B"}"# }
        _ = files
        try await db.queue.write { d in try d.execute(sql: "ALTER TABLE feature RENAME TO feature_unreadable") }
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 0)
        XCTAssertTrue(api.patched.isEmpty, "a patch that would replace photos it could not see is not sent")
    }

    func testARecordIsNotSentFirstWhenItsFilesCannotBeRead() async throws {
        let (db, store, _) = try await world(keys: ["visits[0].photo"], op: "insert") { ids in self.record([self.entry("one", [self.ph(ids[0])])]) }
        let drain = try queueDrain(db, store, EntryAPI())
        let queued = try await db.queuedRows(collectionId: "c1")
        let row = try XCTUnwrap(queued.first)
        let normal = await drain.recordFirst(row)
        XCTAssertFalse(normal, "a record with an entry file goes after its files")
        try await db.queue.write { d in try d.execute(sql: "ALTER TABLE blob RENAME TO blob_unreadable") }
        let unreadable = await drain.recordFirst(row)
        XCTAssertFalse(unreadable, "files that cannot be read keep the old order, never a record with placeholders")
    }

    func testAnUploadedFileTheLiveRecordShowsIsDeletedBySweepAndOneItDoesNotShowIsSetAside() async throws {
        let (db, store, files) = try await world(keys: ["visits[0].photo", "visits[1].photo"], op: "update") { _ in self.record([self.entry("one")]) }
        try await db.setBlobStorage(id: files[0].id, key: "feature-attachment/landed.jpg", url: "https://storage.test/landed.jpg", at: "2026-12-19T10:00:00.000Z")
        try await db.setBlobStorage(id: files[1].id, key: "feature-attachment/missing.jpg", url: "https://storage.test/missing.jpg", at: "2026-12-19T10:00:00.000Z")
        let api = EntryAPI()
        api.live = #"{"features":[{"properties":{"visits":[{"photo":[{"key":"feature-attachment/landed.jpg"}]}]}}]}"#
        _ = try await drain(db, store, api)
        let landed = try await db.blob(id: files[0].id)
        XCTAssertNil(landed, "the write landed: its file goes")
        let missing = try await db.blob(id: files[1].id)
        XCTAssertTrue(OutboxViewModel.isStranded(missing!), "no write names it and the portal lacks it: kept for the person")
    }

    func testTheSweepLeavesAnUploadedFileAloneWhenThePortalCannotBeAsked() async throws {
        let (db, store, files) = try await world(keys: ["visits[0].photo"], op: "update") { _ in self.record([self.entry("one")]) }
        try await db.setBlobStorage(id: files[0].id, key: "feature-attachment/wait.jpg", url: "https://storage.test/wait.jpg", at: "2026-12-19T10:00:00.000Z")
        let api = EntryAPI()
        api.lookupFails = true
        _ = try await drain(db, store, api)
        let kept = try await db.blob(id: files[0].id)
        XCTAssertNotNil(kept)
        XCTAssertFalse(OutboxViewModel.isStranded(kept!))
    }
}
