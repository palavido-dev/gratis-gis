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
    func featuresByEntity(dataLayerId: String, layerKey: String, collectionId: String, globalId: String) async throws -> Data {
        throw PortalError.notFound(message: "none")
    }
    func presignUpload(contentType: String, sizeBytes: Int64) async throws -> PresignedUpload {
        presigns += 1
        return PresignedUpload(uploadUrl: "https://storage.test/put", key: "feature-attachment/k\(presigns).jpg", publicUrl: "https://storage.test/k\(presigns).jpg", maxBytes: nil)
    }
    func putPresigned(uploadUrl: String, data: Data, contentType: String) async throws {}
    func addFormPhotos(dataLayerId: String, layerKey: String, collectionId: String, globalId: String, answers: JSONValue) async throws -> Data? { nil }
}

/// Files taken for the entries of a repeating group, through the drain: they land in the entry their id names, once,
/// and no id leaves the phone.
@MainActor
final class EntryFileDrainTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")
    private var tmp: URL!
    private let record = #"{"visits":[{"_eid":"aaa","note":"one"},{"_eid":"bbb","note":"two"},{"_eid":"ccc","note":"three"}]}"#

    override func setUp() async throws {
        tmp = FileManager.default.temporaryDirectory.appendingPathComponent("efd-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
    }

    private func world(properties: String, keys: [String], op: String = "insert") async throws -> (FieldDatabase, BlobStore, [BlobRecord]) {
        let db = try FieldDatabase()
        try await db.upsert(CollectionRecord(id: "c1", title: "C", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: scope.userId, portal: scope.portal))
        try await db.upsert(LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                        fieldsJson: "[]", schemaHash: "h1", editingPolicy: "open", addable: true, boundFormItemId: "f1"))
        let access = CollectionFieldAccess(layers: [LayerFieldAccess(dataLayerId: "dl", layerKey: "pts", canAdd: true, canEdit: true, canDelete: false, editRows: "own")],
                                           photosAfterRecord: true)
        try await db.upsert(FormRecord(id: CollectionFieldAccess.key("c1"), schemaJson: access.encoded, requiredEngineVersion: nil, cachedAt: "t"))
        try await db.saveQueueRow(QueueRecord(
            id: "q1", collectionId: "c1", op: op, dataLayerId: "dl", layerKey: "pts", globalId: "f1",
            geometryJson: #"{"type":"Point","coordinates":[1,2]}"#, propertiesJson: properties, queuedAt: "2026-12-19T10:00:00.000Z",
            schemaHash: "h", syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: "u1",
            baseObservationId: nil, conflictCurrentJson: nil, portal: scope.portal, mayHaveReachedServer: false))
        let store = BlobStore(supportDir: tmp, db: db)
        var saved: [BlobRecord] = []
        for (i, key) in keys.enumerated() {
            saved.append(try await store.save(BlobRecord(id: UUID().uuidString, collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1",
                                                         fieldKey: key, fileName: "shot\(i).jpg", mimeType: "image/jpeg", sizeBytes: 3,
                                                         capturedAt: "2026-12-19T09:0\(i):00.000Z", ownerUserId: "u1", portal: scope.portal,
                                                         state: BlobStates.pending), data: Data([1, 2, 3])))
        }
        return (db, store, saved)
    }

    private func drain(_ db: FieldDatabase, _ store: BlobStore, _ api: EntryAPI) async throws -> SyncResult {
        try await QueueDrain(db: db, engine: FieldEngineDrain(engine: try FieldEngine.load(from: Bundle(for: FieldEngine.self))), api: api, blobs: store)
            .drain(collectionId: "c1", scope: scope, manual: true)
    }

    private func visits(_ api: EntryAPI) -> [JSONValue] {
        guard case .array(let list)? = api.sentProperties.last?["visits"] else { return [] }
        return list
    }

    func testAFileTakenForAnEntryGoesIntoThatEntryAndNoEntryIdLeavesThePhone() async throws {
        let (db, store, files) = try await world(properties: record, keys: ["visits[~bbb].photo", "visits[~ccc].photo"])
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
        let text = api.sentProperties.last?.jsonString ?? ""
        XCTAssertFalse(text.contains("_eid"))
        XCTAssertFalse(text.contains("[~"))
        let v = visits(api)
        XCTAssertEqual(v.count, 3)
        XCTAssertNil(v[0]["photo"])
        XCTAssertEqual(v[1]["note"], .string("two"))
        if case .array(let a)? = v[1]["photo"] { XCTAssertEqual(a.count, 1) } else { XCTFail("entry two has its file") }
        if case .array(let a)? = v[2]["photo"] { XCTAssertEqual(a.count, 1) } else { XCTFail("entry three has its file") }
        for f in files {
            let left = try await db.blob(id: f.id)
            XCTAssertNil(left, "deleted once the record landed")
        }
    }

    func testARecordThatFailedAfterTheUploadsLandsTheSameFilesInTheSameEntriesOnRetry() async throws {
        let (db, store, files) = try await world(properties: record, keys: ["visits[~bbb].photo", "visits[~ccc].photo"])
        let api = EntryAPI()
        api.failInserts = 1
        let first = try await drain(db, store, api)
        XCTAssertEqual(first.synced, 0)
        XCTAssertEqual(api.presigns, 2)
        for f in files {
            let kept = try await db.blob(id: f.id)
            XCTAssertNotNil(kept, "the files wait for the retry")
        }
        // A new drain, as after the app is reopened.
        let second = try await drain(db, store, api)
        XCTAssertEqual(second.synced, 1)
        XCTAssertEqual(api.presigns, 2, "the bytes were not sent again")
        let v = visits(api)
        XCTAssertNil(v[0]["photo"])
        if case .array(let a)? = v[1]["photo"] { XCTAssertEqual(a.count, 1) } else { XCTFail("entry two has its file") }
        if case .array(let a)? = v[2]["photo"] { XCTAssertEqual(a.count, 1) } else { XCTFail("entry three has its file") }
    }

    func testAFileWhoseEntryIsGoneIsNeitherUploadedNorThrownAwayAndShowsAsNeedingAttention() async throws {
        let (db, store, files) = try await world(properties: #"{"visits":[{"_eid":"aaa","note":"one"},{"_eid":"ccc","note":"three"}]}"#,
                                                 keys: ["visits[~bbb].photo", "visits[~ccc].photo"])
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(api.presigns, 1, "only the file whose entry is there went up")
        let v = visits(api)
        XCTAssertEqual(v.count, 2)
        XCTAssertNil(v[0]["photo"])
        if case .array(let a)? = v[1]["photo"] { XCTAssertEqual(a.count, 1) } else { XCTFail("entry three has its file") }
        let orphan = try await db.blob(id: files[0].id)
        XCTAssertEqual(orphan?.state, BlobStates.failed)
        let sent = try await db.blob(id: files[1].id)
        XCTAssertNil(sent)
    }

    private func patchedVisits(_ api: EntryAPI) -> [JSONValue] {
        guard case .array(let list)? = api.patched.last?["visits"] else { return [] }
        return list
    }

    private let stored = #"{"name":"old.jpg","mimeType":"image/jpeg","sizeBytes":9,"url":"https://storage.test/old.jpg","key":"feature-attachment/old.jpg"}"#

    func testAFileAddedToAnEntryOfAnEditGoesAfterWhatTheEntryHolds() async throws {
        let (db, store, files) = try await world(
            properties: #"{"visits":[{"_eid":"aaa","note":"one","photo":[\#(stored)]},{"_eid":"bbb","note":"two"}]}"#,
            keys: ["visits[~aaa].photo"], op: "update")
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
        let text = api.patched.last?.jsonString ?? ""
        XCTAssertFalse(text.contains("_eid"))
        XCTAssertFalse(text.contains("[~"))
        let v = patchedVisits(api)
        guard case .array(let photos)? = v[0]["photo"] else { return XCTFail("entry one has files") }
        XCTAssertEqual(photos.count, 2)
        XCTAssertEqual(photos[0]["key"], .string("feature-attachment/old.jpg"), "what the entry held comes first")
        XCTAssertNil(v[1]["photo"])
        let left = try await db.blob(id: files[0].id)
        XCTAssertNil(left)
    }

    func testAStoredFileThePersonTookOffStaysOffWhenANewOneIsAdded() async throws {
        // The saved entry holds no stored file any more: the server's copy is not consulted.
        let (db, store, _) = try await world(
            properties: #"{"visits":[{"_eid":"aaa","note":"one"}]}"#, keys: ["visits[~aaa].photo"], op: "update")
        let api = EntryAPI()
        _ = try await drain(db, store, api)
        guard case .array(let photos)? = patchedVisits(api)[0]["photo"] else { return XCTFail("entry one has its file") }
        XCTAssertEqual(photos.count, 1)
        XCTAssertNotEqual(photos[0]["key"], .string("feature-attachment/old.jpg"))
    }

    func testAnEditsFileWhoseEntryIsGoneIsKeptAndFlagged() async throws {
        let (db, store, files) = try await world(
            properties: #"{"visits":[{"_eid":"aaa","note":"one"}]}"#, keys: ["visits[~bbb].photo"], op: "update")
        let api = EntryAPI()
        _ = try await drain(db, store, api)
        XCTAssertEqual(api.presigns, 0)
        let orphan = try await db.blob(id: files[0].id)
        XCTAssertEqual(orphan?.state, BlobStates.failed)
    }

    func testAnEntryFileThatOnlyFailedOnABadConnectionIsRetriedAndSent() async throws {
        let (db, store, files) = try await world(properties: #"{"visits":[{"_eid":"aaa","note":"one"}]}"#, keys: ["visits[~aaa].photo"], op: "update")
        try await db.settleBlob(id: files[0].id, state: BlobStates.failed, retryCount: 1,
                                failureJson: #"{"code":"sync.unexpected","params":{"error":"timeout"}}"#, attemptAt: nil)
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
        if case .array(let a)? = patchedVisits(api)[0]["photo"] { XCTAssertEqual(a.count, 1) } else { XCTFail("the file was sent") }
        let gone = try await db.blob(id: files[0].id)
        XCTAssertNil(gone)
    }

    func testAFileWithNoPlaceLeftIsNeverRetriedOrThrownAway() async throws {
        let (db, store, files) = try await world(properties: #"{"visits":[{"_eid":"aaa","note":"one"}]}"#, keys: ["visits[~aaa].photo"], op: "update")
        try await db.settleBlob(id: files[0].id, state: BlobStates.failed, retryCount: 1,
                                failureJson: #"{"code":"sync.entryGone"}"#, attemptAt: nil)
        let api = EntryAPI()
        _ = try await drain(db, store, api)
        _ = try await drain(db, store, api)
        XCTAssertEqual(api.presigns, 0)
        let kept = try await db.blob(id: files[0].id)
        XCTAssertTrue(OutboxViewModel.isStranded(kept!))
    }

    private func reapplier(_ db: FieldDatabase, _ store: BlobStore, _ api: EntryAPI) throws -> QueueDrain {
        QueueDrain(db: db, engine: FieldEngineDrain(engine: try FieldEngine.load(from: Bundle(for: FieldEngine.self))), api: api, blobs: store)
    }

    func testAConflictPatchNeverCarriesAnEntryIdWhateverTheRowHolds() async throws {
        let (db, store, _) = try await world(properties: #"{"visits":[{"_eid":"aaa","note":"one"}]}"#, keys: [], op: "update")
        let row = try await db.queuedRows(scope: scope).first!
        let api = EntryAPI()
        let plan = ConflictReapplyPlan.patch(featureId: "f1", properties: JSONValue.parse(#"{"visits":[{"_eid":"aaa","note":"one"}]}"#)!, geometry: nil, baseObservationId: "obs")
        _ = try await reapplier(db, store, api).reapply(row, plan: plan, scope: scope)
        let text = api.patched.last?.jsonString ?? ""
        XCTAssertFalse(text.contains("_eid"))
        XCTAssertTrue(text.contains("one"))
    }

    func testKeepingTheServersVersionLeavesAnEntryFileOnThePhoneAndShowsItInTheOutbox() async throws {
        let (db, store, files) = try await world(properties: #"{"visits":[{"_eid":"aaa","note":"mine"}]}"#, keys: ["visits[~aaa].photo"], op: "update")
        let row = try await db.queuedRows(scope: scope).first!
        let api = EntryAPI()
        let plan = ConflictReapplyPlan.patch(featureId: "f1", properties: .object(["note": .string("theirs")]), geometry: nil, baseObservationId: "obs")
        _ = try await reapplier(db, store, api).reapply(row, plan: plan, scope: scope)
        let text = api.patched.last?.jsonString ?? ""
        XCTAssertFalse(text.contains("_eid"))
        XCTAssertFalse(text.contains("[~"))
        let kept = try await db.blob(id: files[0].id)
        XCTAssertEqual(kept?.state, BlobStates.failed)
        XCTAssertTrue(OutboxViewModel.isStranded(kept!), "the Outbox lists it under what needs the person")
    }

    // MARK: offline orders with more than one unsent write of the same record

    private let one = #"{"visits":[{"_eid":"aaa","note":"one"}]}"#
    private let two = #"{"visits":[{"_eid":"aaa","note":"one"},{"_eid":"bbb","note":"two"}]}"#

    /// A second unsent write of the same record, queued after the first.
    private func addRow(_ db: FieldDatabase, id: String, op: String, properties: String, at: String) async throws {
        try await db.saveQueueRow(QueueRecord(
            id: id, collectionId: "c1", op: op, dataLayerId: "dl", layerKey: "pts", globalId: "f1",
            geometryJson: #"{"type":"Point","coordinates":[1,2]}"#, propertiesJson: properties, queuedAt: at,
            schemaHash: "h", syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: "u1",
            baseObservationId: nil, conflictCurrentJson: nil, portal: scope.portal, mayHaveReachedServer: false))
    }

    func testASecondOfflineEditThatAddsAnEntryWithAPhotoKeepsItsPhotoWhenTheFirstEditSendsFirst() async throws {
        let (db, store, files) = try await world(properties: one, keys: ["visits[~bbb].photo"], op: "update")
        try await addRow(db, id: "q2", op: "update", properties: two, at: "2026-12-19T11:00:00.000Z")
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 2)
        XCTAssertFalse(api.patched.first?.jsonString.contains("storage.test") ?? true, "the first edit does not carry the second edit's photo")
        XCTAssertTrue(api.patched.last?.jsonString.contains("storage.test") ?? false, "the second edit carries it")
        let left = try await db.blob(id: files[0].id)
        XCTAssertNil(left)
    }

    func testAnEditThatAddsAnEntryWithAPhotoToAnUnsentNewRecordKeepsItsPhoto() async throws {
        let (db, store, files) = try await world(properties: one, keys: ["visits[~bbb].photo"], op: "insert")
        try await addRow(db, id: "q2", op: "update", properties: two, at: "2026-12-19T11:00:00.000Z")
        let api = EntryAPI()
        _ = try await drain(db, store, api)
        let b = try await db.blob(id: files[0].id)
        XCTAssertFalse(b.map { OutboxViewModel.isStranded($0) } ?? false, "never flagged while the edit holds its entry")
        XCTAssertFalse(api.sentProperties.last?.jsonString.contains("storage.test") ?? false, "the insert does not take the edit's photo")
    }

    func testAFileHeldForAnEditStillOpenOnScreenIsLeftAloneWhenTheEarlierEditSends() async throws {
        let (db, store, files) = try await world(properties: one, keys: ["visits[~bbb].photo"], op: "update")
        try await db.setBlobState(id: files[0].id, state: BlobStates.held)
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
        let held = try await db.blob(id: files[0].id)
        XCTAssertEqual(held?.state, BlobStates.held)
    }

    func testAConflictOnTheFirstEditKeepsAFileThatAWaitingEditStillHoldsWhicheverSideIsKept() async throws {
        for keepMine in [true, false] {
            let (db, store, files) = try await world(properties: two, keys: ["visits[~bbb].photo"], op: "update")
            try await addRow(db, id: "q2", op: "update", properties: two, at: "2026-12-19T11:00:00.000Z")
            let first = try await db.queuedRows(scope: scope).first { $0.id == "q1" }!
            let api = EntryAPI()
            let props = keepMine ? JSONValue.parse(two)! : JSONValue.parse(#"{"note":"theirs"}"#)!
            let plan = ConflictReapplyPlan.patch(featureId: "f1", properties: props, geometry: nil, baseObservationId: "obs")
            _ = try await reapplier(db, store, api).reapply(first, plan: plan, scope: scope)
            let kept = try await db.blob(id: files[0].id)
            XCTAssertNotNil(kept, "kept for the waiting edit (keepMine=\(keepMine))")
            XCTAssertFalse(kept.map { OutboxViewModel.isStranded($0) } ?? true)
            XCTAssertFalse(api.patched.last?.jsonString.contains("_eid") ?? false)
        }
    }

    func testAnEntryTheSecondEditRemovesTakesItsPhotoBeforeEitherEditSends() async throws {
        let (db, store, files) = try await world(properties: two, keys: ["visits[~bbb].photo"], op: "update")
        let support = PhotoSupport(store: store, db: db, scope: scope, collectionId: "c1", dataLayerId: "dl", layerKey: "pts", featureId: "f1")
        await support.deleteEntryFiles(ids: ["bbb"])
        let gone = try await db.blob(id: files[0].id)
        XCTAssertNil(gone)
        let api = EntryAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertFalse(api.patched.last?.jsonString.contains("storage.test") ?? false)
    }
}
