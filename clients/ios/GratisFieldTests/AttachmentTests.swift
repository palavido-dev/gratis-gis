// SPDX-License-Identifier: AGPL-3.0-or-later
import UIKit
import XCTest
@testable import GratisField

private final class AttachAPI: FeatureWriteAPI {
    var insertError: Error?
    var registerError: Error?
    private(set) var registered: [(feature: String, name: String, key: String)] = []
    private(set) var uploads = 0

    func insertFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String,
                       geometry: JSONValue?, properties: JSONValue) async throws {
        if let insertError { throw insertError }
    }
    func featuresByEntity(dataLayerId: String, layerKey: String, collectionId: String, globalId: String) async throws -> Data {
        throw PortalError.notFound(message: "none")
    }
    func presignUpload(contentType: String, sizeBytes: Int64) async throws -> PresignedUpload {
        PresignedUpload(uploadUrl: "https://storage.test/put", key: "feature-attachment/k.jpg", publicUrl: "https://storage.test/k.jpg", maxBytes: nil)
    }
    func putPresigned(uploadUrl: String, data: Data, contentType: String) async throws { uploads += 1 }
    func registerAttachment(dataLayerId: String, layerKey: String, globalId: String, fileName: String, mime: String,
                            sizeBytes: Int64, storageKey: String, storageUrl: String) async throws {
        if let registerError { throw registerError }
        registered.append((globalId, fileName, storageKey))
    }
}

@MainActor
final class AttachmentTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")
    private var tmp: URL!

    override func setUp() async throws {
        tmp = FileManager.default.temporaryDirectory.appendingPathComponent("attach-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
    }

    private func engine() throws -> FieldEngine { try FieldEngine.load(from: Bundle(for: FieldEngine.self)) }

    private func world(attachments: Bool = true, photoQuestion: Bool = false) async throws -> (FieldDatabase, CollectionRecord, LayerRecord, BlobStore) {
        let db = try FieldDatabase()
        let collection = CollectionRecord(id: "c1", title: "C", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: scope.userId, portal: scope.portal)
        var layer = LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                fieldsJson: "[]", schemaHash: "h1", editingPolicy: "open", addable: true, boundFormItemId: "f1")
        layer.attachmentsEnabled = attachments
        try await db.upsert(collection)
        try await db.upsert(layer)
        let extra = photoQuestion ? #",{"id":"pics","type":"photo","label":"Pics"}"# : ""
        let form = #"{"schemaVersion":1,"id":"f1","title":"T","questions":[{"id":"name","type":"text","label":"Name"}"# + extra + "]}"
        try await db.upsert(FormRecord(id: "f1", schemaJson: form, requiredEngineVersion: nil, cachedAt: "t"))
        return (db, collection, layer, BlobStore(supportDir: tmp, db: db))
    }

    private func photo(_ store: BlobStore, state: String, feature: String = "f1", owner: String = "u1") async throws -> BlobRecord {
        let row = BlobRecord(id: UUID().uuidString, collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: feature, fieldKey: nil,
                             fileName: "shot.jpg", mimeType: "image/jpeg", sizeBytes: 3, capturedAt: "2026-12-08T09:00:00.000Z",
                             ownerUserId: owner, portal: scope.portal, state: state)
        return try await store.save(row, data: Data([1, 2, 3]))
    }

    private func queueInsert(_ db: FieldDatabase) async throws {
        try await db.saveQueueRow(QueueRecord(
            id: "q1", collectionId: "c1", op: "insert", dataLayerId: "dl", layerKey: "pts", globalId: "f1",
            geometryJson: #"{"type":"Point","coordinates":[1,2]}"#, propertiesJson: #"{"name":"A"}"#, queuedAt: "2026-12-08T10:00:00.000Z",
            schemaHash: "h", syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: "u1",
            baseObservationId: nil, conflictCurrentJson: nil, portal: scope.portal, mayHaveReachedServer: false))
    }

    private func drain(_ db: FieldDatabase, _ store: BlobStore, _ api: AttachAPI) async throws -> SyncResult {
        try await QueueDrain(db: db, engine: FieldEngineDrain(engine: try engine()), api: api, blobs: store)
            .drain(collectionId: "c1", scope: scope, manual: true)
    }

    func testAPhotoOnTheRecordIsStoredThenRegisteredAfterTheInsertLands() async throws {
        let (db, _, _, store) = try await world()
        let shot = try await photo(store, state: "pending")
        try await queueInsert(db)
        let api = AttachAPI()
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(api.uploads, 1)
        XCTAssertEqual(api.registered.count, 1)
        XCTAssertEqual(api.registered.first?.feature, "f1")
        XCTAssertEqual(api.registered.first?.key, "feature-attachment/k.jpg")
        let gone = try await db.blob(id: shot.id)
        XCTAssertNil(gone, "deleted only after the portal registered it")
        XCTAssertEqual(r.remaining, 0)
    }

    func testAPhotoWaitsWhileItsInsertIsStillQueued() async throws {
        let (db, _, _, store) = try await world()
        let shot = try await photo(store, state: "pending")
        try await queueInsert(db)
        let api = AttachAPI()
        api.insertError = PortalError.server(status: 503, message: "busy")
        let r = try await drain(db, store, api)
        XCTAssertEqual(api.uploads, 0)
        XCTAssertTrue(api.registered.isEmpty)
        let kept = try await db.blob(id: shot.id)
        XCTAssertEqual(kept?.state, "pending")
        XCTAssertEqual(r.remaining, 2, "the record and its photo are both still waiting")
    }

    func testAHeldPhotoAndAnotherAccountsPhotoAreNotSent() async throws {
        let (db, _, _, store) = try await world()
        _ = try await photo(store, state: "held")
        _ = try await photo(store, state: "pending", feature: "f2", owner: "u2")
        let api = AttachAPI()
        _ = try await drain(db, store, api)
        XCTAssertEqual(api.uploads, 0)
        XCTAssertTrue(api.registered.isEmpty)
    }

    func testARefusedRegistrationKeepsThePhotoAndCountsAnAttempt() async throws {
        let (db, _, _, store) = try await world()
        let shot = try await photo(store, state: "pending")
        let api = AttachAPI()
        api.registerError = PortalError.server(status: 503, message: "busy")
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.failed, 1)
        let kept = try await db.blob(id: shot.id)
        XCTAssertEqual(kept?.state, "failed")
        XCTAssertEqual(kept?.retryCount, 1)
        XCTAssertNotNil(store.data(shot.id), "the bytes stay for the next try")
        // The next pass sends it, and the stored object is reused rather than uploaded again.
        api.registerError = nil
        _ = try await drain(db, store, api)
        XCTAssertEqual(api.uploads, 1)
        XCTAssertEqual(api.registered.count, 1)
    }

    func testNoAnswerPutsThePhotoBackWithoutCountingAnAttempt() async throws {
        let (db, _, _, store) = try await world()
        let shot = try await photo(store, state: "pending")
        let api = AttachAPI()
        api.registerError = URLError(.notConnectedToInternet)
        _ = try await drain(db, store, api)
        let kept = try await db.blob(id: shot.id)
        XCTAssertEqual(kept?.state, "pending")
        XCTAssertEqual(kept?.retryCount, 0)
    }

    func testASecondClaimOnTheSameStateAndAttemptFails() async throws {
        let (db, _, _, store) = try await world()
        let shot = try await photo(store, state: "pending")
        let first = try await db.claimBlob(id: shot.id, expectedState: "pending", expectedAttemptAt: nil, attemptAt: "2026-12-08T10:00:00.000Z")
        XCTAssertTrue(first)
        let second = try await db.claimBlob(id: shot.id, expectedState: "pending", expectedAttemptAt: nil, attemptAt: "2026-12-08T10:00:01.000Z")
        XCTAssertFalse(second, "another pass already holds it")
        let row = try await db.blob(id: shot.id)
        XCTAssertEqual(row?.state, "uploading")
    }

    // MARK: the form

    func testTheFormOffersPhotosOnARecordOnlyWhenTheLayerTakesAttachments() async throws {
        let (db, c, l, store) = try await world(attachments: false)
        let setup = FormCaptureSetup(collection: c, layer: l, scope: scope, featureId: "f1",
                                     geometry: Geometries.geoJSON(.point, [LatLon(lat: 33.5, lon: -117.2)]), fix: nil)
        let off = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        XCTAssertNil(off.attachments)
        var on = l
        on.attachmentsEnabled = true
        let setupOn = FormCaptureSetup(collection: c, layer: on, scope: scope, featureId: "f2",
                                       geometry: Geometries.geoJSON(.point, [LatLon(lat: 33.5, lon: -117.2)]), fix: nil)
        let enabled = try await FormCaptureModel.prepare(setupOn, db: db, engine: try engine(), blobs: store)
        XCTAssertEqual(enabled.attachments?.canAdd, true)
    }

    func testAFormWithAPhotoQuestionHasNoSecondPlaceToAddPhotos() async throws {
        let (db, c, l, store) = try await world(photoQuestion: true)
        let setup = FormCaptureSetup(collection: c, layer: l, scope: scope, featureId: "f1",
                                     geometry: Geometries.geoJSON(.point, [LatLon(lat: 33.5, lon: -117.2)]), fix: nil)
        let m = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        XCTAssertNotNil(m.photos, "the photo question takes photos")
        XCTAssertEqual(m.attachments?.canAdd, false, "the record's own Photos section does not offer a second place to add")
    }

    func testAnEditOfAFormWithAPhotoQuestionStillListsAndDeletesThePhotosTheRecordHas() async throws {
        let (db, c, l, store) = try await world(photoQuestion: true)
        var deleted: [String] = []
        let found = ExistingAttachments(count: 1, items: [ExistingAttachment(id: "a1", name: "one.jpg")])
        let m = try await FormCaptureModel.prepare(editSetup(c, l), db: db, engine: try engine(), blobs: store,
                                                   existingAttachments: { found }, deleteExisting: { deleted.append($0.id) })
        XCTAssertEqual(m.attachments?.canAdd, false)
        for _ in 0..<50 where m.attachments?.existingItems.isEmpty != false { try await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertEqual(m.attachments?.existingItems.map(\.id), ["a1"])
        await m.attachments?.deleteExisting?(ExistingAttachment(id: "a1", name: "one.jpg"))
        XCTAssertEqual(deleted, ["a1"])
    }

    func testARecordPhotoHasNoQuestionKeyAndIsReleasedOnSubmit() async throws {
        let (db, c, l, store) = try await world()
        let setup = FormCaptureSetup(collection: c, layer: l, scope: scope, featureId: "f1",
                                     geometry: Geometries.geoJSON(.point, [LatLon(lat: 33.5, lon: -117.2)]), fix: nil)
        let m = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        let support = try XCTUnwrap(m.photos)
        let jpeg = try XCTUnwrap(UIGraphicsImageRenderer(size: CGSize(width: 40, height: 40)).image { c in
            UIColor.blue.setFill(); c.fill(CGRect(x: 0, y: 0, width: 40, height: 40)) }.pngData())
        let added = try await support.add(questionKey: PhotoSupport.attachmentsKey, image: jpeg)
        XCTAssertNil(added.record.fieldKey)
        XCTAssertEqual(added.record.state, "held")
        m.attachments?.ids = [added.record.id]
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let after = try await db.blob(id: added.record.id)
        XCTAssertEqual(after?.state, "pending", "released with the queued insert")
    }

    func testAResumedDraftShowsThePhotosItHolds() async throws {
        let (db, c, l, store) = try await world(attachments: false)
        let kept = try await photo(store, state: "held")
        let setup = FormCaptureSetup(collection: c, layer: l, scope: scope, featureId: "f1",
                                     geometry: Geometries.geoJSON(.point, [LatLon(lat: 33.5, lon: -117.2)]), fix: nil)
        let m = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        XCTAssertEqual(m.attachments?.ids, [kept.id])
        XCTAssertEqual(m.attachments?.canAdd, false, "a layer that refuses attachments shows what is held but takes no more")
    }

    func testAResumedDraftOnAFormWithAPhotoQuestionKeepsItsHeldRecordPhotoAndCanDropIt() async throws {
        let (db, c, l, store) = try await world(photoQuestion: true)
        let kept = try await photo(store, state: "held")
        let setup = FormCaptureSetup(collection: c, layer: l, scope: scope, featureId: "f1",
                                     geometry: Geometries.geoJSON(.point, [LatLon(lat: 33.5, lon: -117.2)]), fix: nil)
        let m = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        XCTAssertEqual(m.attachments?.ids, [kept.id], "the held photo still shows although adding is off")
        XCTAssertEqual(m.attachments?.canAdd, false)
        await m.photos?.remove(kept.id)
        let gone = try await db.blob(id: kept.id)
        XCTAssertNil(gone, "it can be taken off")
    }

    /// The sign-in screen replaces the form when the session ends: the form's `onDisappear` runs `leave()`, which saves under the
    /// account the form was opened for (not the live session), so the same person gets answers and photo back after signing in.
    func testASessionThatEndsUnderAHalfFilledFormKeepsItsAnswersAndHeldPhoto() async throws {
        let (db, c, l, store) = try await world(attachments: true)
        let setup = FormCaptureSetup(collection: c, layer: l, scope: scope, featureId: "f1",
                                     geometry: Geometries.geoJSON(.point, [LatLon(lat: 33.5, lon: -117.2)]), fix: nil)
        let open = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), blobs: store)
        open.controller.answer("name", .string("kept"), raw: "kept")
        let kept = try await photo(store, state: "held")
        await open.leave()

        let draft = try await db.draft(id: "f1")
        XCTAssertNotNil(draft, "the answers were saved as a draft when the form went away")
        XCTAssertEqual(draft?.ownerUserId, scope.userId)
        let heldPhoto = try await db.blob(id: kept.id)
        XCTAssertEqual(heldPhoto?.state, "held", "the photo is still held for the draft")

        // The same person signs in again and opens the draft.
        let again = try await FormCaptureModel.prepare(setup, db: db, engine: try engine(), draft: draft, blobs: store)
        XCTAssertEqual(again.controller.snapshot.response["name"], .string("kept"))
        XCTAssertEqual(again.attachments?.ids, [kept.id])

        // A different person is not offered it: the draft and the photo stay the first person's.
        let other = AccountScope(userId: "u2", portal: scope.portal)
        if let draft { XCTAssertFalse(other.ownsDraft(draft)) }
        let theirs = try await db.blobs(scope: other)
        XCTAssertTrue(theirs.isEmpty, "the first person's photo is not the other person's")
        let mine = try await db.blobs(scope: scope)
        XCTAssertEqual(mine.map(\.id), [kept.id])
    }

    // MARK: editing an existing record

    private func editSetup(_ c: CollectionRecord, _ l: LayerRecord) -> FormCaptureSetup {
        var s = FormCaptureSetup(collection: c, layer: l, scope: scope, featureId: "f1", geometry: nil, fix: nil)
        s.editing = FormEditContext(original: ["name": .string("A")], baseObservationId: "obs-1")
        return s
    }

    private func png() throws -> Data {
        try XCTUnwrap(UIGraphicsImageRenderer(size: CGSize(width: 40, height: 40)).image { c in
            UIColor.blue.setFill(); c.fill(CGRect(x: 0, y: 0, width: 40, height: 40)) }.pngData())
    }

    func testAnEditOfALayerWithAttachmentsOffersPhotosAndCountsWhatIsThere() async throws {
        let (db, c, l, store) = try await world()
        let m = try await FormCaptureModel.prepare(editSetup(c, l), db: db, engine: try engine(), blobs: store, existingAttachments: { ExistingAttachments(count: 3) })
        XCTAssertEqual(m.attachments?.canAdd, true)
        XCTAssertNil(m.photos, "the form's own photo questions are not offered in an edit")
        for _ in 0..<50 where m.attachments?.existing == nil { try await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertEqual(m.attachments?.existing, 3)
    }

    func testEditingAQueuedRecordKeepsItsFilesAndDoesNotResendThem() async throws {
        let (db, c, l, store) = try await world(photoQuestion: true)
        let row = BlobRecord(id: "form-photo-1", collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1", fieldKey: "pics",
                             fileName: "shot.jpg", mimeType: "image/jpeg", sizeBytes: 3, capturedAt: "2026-12-13T09:00:00.000Z",
                             ownerUserId: "u1", portal: scope.portal, state: BlobStates.pending)
        _ = try await store.save(row, data: Data([1, 2, 3]))
        try await queueInsert(db)
        let m = try await FormCaptureModel.prepare(editSetup(c, l), db: db, engine: try engine(), blobs: store)
        XCTAssertNotNil(m.photos, "an edit takes files on its photo, audio and file questions")
        XCTAssertEqual(AnswerCodec.toBlobIds(m.controller.snapshot.response["pics"]), ["form-photo-1"], "the queued record's photo is in its edit form")
        let kept = try await db.blob(id: "form-photo-1")
        XCTAssertNotNil(kept, "opening the edit does not throw the queued photo away")
        m.controller.answer("name", .string("B"), raw: "B")
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let rows = try await db.queuedRows(collectionId: "c1")
        // The edit folds into the record still waiting to be sent.
        let queued = try XCTUnwrap(rows.first { $0.globalId == "f1" })
        let props = try XCTUnwrap(JSONValue.parse(queued.propertiesJson ?? "")?.objectValue)
        XCTAssertEqual(props["name"]?.stringValue, "B")
        XCTAssertNil(props["pics"], "the photo the record already holds is not sent again")
        let still = try await db.blob(id: "form-photo-1")
        XCTAssertNotNil(still)
    }

    func testDeletingAnExistingAttachmentTakesItOffTheListAndTellsTheHost() async throws {
        let (db, c, l, store) = try await world()
        var deleted: [String] = []
        let found = ExistingAttachments(count: 2, items: [ExistingAttachment(id: "a1", name: "one.jpg"), ExistingAttachment(id: "a2", name: "two.jpg")])
        let m = try await FormCaptureModel.prepare(editSetup(c, l), db: db, engine: try engine(), blobs: store,
                                                   existingAttachments: { found }, deleteExisting: { deleted.append($0.id) })
        for _ in 0..<50 where m.attachments?.existingItems.isEmpty != false { try await Task.sleep(nanoseconds: 20_000_000) }
        XCTAssertEqual(m.attachments?.existingItems.map(\.id), ["a1", "a2"])
        await m.attachments?.deleteExisting?(ExistingAttachment(id: "a1", name: "one.jpg"))
        XCTAssertEqual(m.attachments?.existingItems.map(\.id), ["a2"])
        XCTAssertEqual(m.attachments?.existing, 1)
        XCTAssertEqual(deleted, ["a1"])
    }

    func testTheListLeavesOutQueuedDeletesAndFormPhotoAnswers() {
        func a(_ id: String, _ url: String?) -> AttachmentSummary { AttachmentSummary(id: id, fileName: "\(id).jpg", mime: "image/jpeg", sizeBytes: nil, storageUrl: url) }
        let list = [a("a1", "https://p/storage/k1.jpg"), a("a2", "https://p/storage/k2.jpg"), a("a3", nil), a("a4", "https://p/storage/k4.jpg")]
        let r = ExistingAttachments.from(list, hidden: ["a4"], answerTails: ["k2.jpg"])
        XCTAssertEqual(r.items.map(\.id), ["a1", "a3"], "a form photo answer and a delete already queued are not listed")
        XCTAssertEqual(r.count, 2, "the count is the record's own photos, without form photo answers and waiting deletes")
    }

    func testAFailedDeleteBringsTheItemBackWithTheReason() async throws {
        let (db, c, l, store) = try await world()
        struct Boom: LocalizedError { var errorDescription: String? { "disk full" } }
        let found = ExistingAttachments(count: 1, items: [ExistingAttachment(id: "a1", name: "one.jpg")])
        let m = try await FormCaptureModel.prepare(editSetup(c, l), db: db, engine: try engine(), blobs: store,
                                                   existingAttachments: { found }, deleteExisting: { _ in throw Boom() })
        for _ in 0..<50 where m.attachments?.existingItems.isEmpty != false { try await Task.sleep(nanoseconds: 20_000_000) }
        await m.attachments?.deleteExisting?(ExistingAttachment(id: "a1", name: "one.jpg"))
        XCTAssertEqual(m.attachments?.existingItems.map(\.id), ["a1"])
        XCTAssertEqual(m.attachments?.existing, 1)
        XCTAssertEqual(m.attachments?.message, "disk full")
    }

    func testAnEditOfALayerThatRefusesAttachmentsOffersNone() async throws {
        let (db, c, l, store) = try await world(attachments: false)
        let m = try await FormCaptureModel.prepare(editSetup(c, l), db: db, engine: try engine(), blobs: store)
        XCTAssertNil(m.attachments)
    }

    func testPhotosAloneAreReleasedWithNoUpdateQueued() async throws {
        let (db, c, l, store) = try await world()
        let m = try await FormCaptureModel.prepare(editSetup(c, l), db: db, engine: try engine(), blobs: store)
        let support = try XCTUnwrap(m.attachments?.photos)
        let added = try await support.add(questionKey: PhotoSupport.attachmentsKey, image: try png())
        m.attachments?.ids = [added.record.id]
        let ok = await m.submit()
        XCTAssertTrue(ok, "photos are a change of their own")
        XCTAssertTrue(m.submitted)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertTrue(rows.isEmpty, "no property changed, so no update")
        let state = try await db.blob(id: added.record.id)?.state
        XCTAssertEqual(state, "pending")
    }

    func testPhotosAndAnAnswerChangeGoTogether() async throws {
        let (db, c, l, store) = try await world()
        let m = try await FormCaptureModel.prepare(editSetup(c, l), db: db, engine: try engine(), blobs: store)
        let added = try await XCTUnwrap(m.attachments?.photos).add(questionKey: PhotoSupport.attachmentsKey, image: try png())
        m.attachments?.ids = [added.record.id]
        m.controller.answer("name", .string("B"), raw: "B")
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(rows.map(\.op), ["update"])
        let state = try await db.blob(id: added.record.id)?.state
        XCTAssertEqual(state, "pending")
    }

    func testPhotosTakenForAnEditThatIsLeftAreDeleted() async throws {
        let (db, c, l, store) = try await world()
        let m = try await FormCaptureModel.prepare(editSetup(c, l), db: db, engine: try engine(), blobs: store)
        let added = try await XCTUnwrap(m.attachments?.photos).add(questionKey: PhotoSupport.attachmentsKey, image: try png())
        await m.leave()
        let gone = try await db.blob(id: added.record.id)
        XCTAssertNil(gone)
    }

    func testHeldPhotosFromAnEditThatWasNeverSavedAreClearedWhenTheNextEditOpens() async throws {
        let (db, c, l, store) = try await world()
        let stale = try await photo(store, state: "held")
        let sent = try await photo(store, state: "pending")
        _ = try await FormCaptureModel.prepare(editSetup(c, l), db: db, engine: try engine(), blobs: store)
        let staleAfter = try await db.blob(id: stale.id)
        XCTAssertNil(staleAfter)
        let sentAfter = try await db.blob(id: sent.id)
        XCTAssertNotNil(sentAfter, "a photo already released is left to send")
    }
}
