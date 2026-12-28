// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

private final class FakeWriteAPI: FeatureWriteAPI {
    var insertError: Error?
    var landed = false
    private(set) var inserts: [String] = []
    private(set) var lookups = 0
    /// Called at the start of every server lookup, so a test can look at the phone while the drain waits on the portal.
    var onLookup: (() async -> Void)?

    func insertFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String,
                       geometry: JSONValue?, properties: JSONValue) async throws {
        inserts.append(globalId)
        sentProperties.append(properties)
        if let insertError { throw insertError }
    }

    var presignError: Error?
    private(set) var uploads: [Int] = []
    private(set) var presigns = 0

    func presignUpload(contentType: String, sizeBytes: Int64) async throws -> PresignedUpload {
        presigns += 1
        if let presignError { throw presignError }
        return PresignedUpload(uploadUrl: "https://storage.test/put/\(presigns)", key: "k\(presigns)", publicUrl: "https://storage.test/k\(presigns)", maxBytes: nil)
    }

    func putPresigned(uploadUrl: String, data: Data, contentType: String) async throws { uploads.append(data.count) }

    var sentProperties: [JSONValue] = []

    var deleteError: Error?
    private(set) var deletedAttachments: [String] = []

    func deleteAttachment(dataLayerId: String, layerKey: String, globalId: String, attachmentId: String, collectionId: String) async throws {
        deletedAttachments.append("\(collectionId)/\(attachmentId)")
        if let deleteError { throw deleteError }
    }

    func featuresByEntity(dataLayerId: String, layerKey: String, collectionId: String, globalId: String) async throws -> Data {
        lookups += 1
        await onLookup?()
        if landed {
            return Data(#"{"features":[{"type":"Feature","id":"\#(globalId)","geometry":null,"properties":{"_observation_id":"o1","_created_by":"u1"}}]}"#.utf8)
        }
        throw PortalError.notFound(message: "none")
    }
}

final class QueueDrainTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")

    private func engine() throws -> DrainEngine { FieldEngineDrain(engine: try FieldEngine.load(from: Bundle(for: FieldEngine.self))) }

    private func row(_ id: String, owner: String = "u1", portal: String? = nil, status: String = "pending", marked: Bool = false,
                     queuedAt: String = "2026-12-06T10:00:00.000Z", lastAttempt: String? = nil, retries: Int? = nil) -> QueueRecord {
        QueueRecord(id: "q-\(id)", collectionId: "c1", op: "insert", dataLayerId: "dl", layerKey: "pts", globalId: id,
                    geometryJson: #"{"type":"Point","coordinates":[-117.2,33.5]}"#, propertiesJson: #"{"name":"A"}"#,
                    queuedAt: queuedAt, schemaHash: "h", syncStatus: status, failureJson: nil, lastAttemptAt: lastAttempt, retryCount: retries,
                    ownerUserId: owner, baseObservationId: nil, conflictCurrentJson: nil, portal: portal ?? scope.portal, mayHaveReachedServer: marked)
    }

    private func drain(_ db: FieldDatabase, _ api: FakeWriteAPI, manual: Bool = false, sessionOK: Bool = true) async throws -> SyncResult {
        let drain = QueueDrain(db: db, engine: try engine(), api: api, sessionMatches: { _ in sessionOK })
        return try await drain.drain(collectionId: "c1", scope: scope, manual: manual)
    }

    func testAnInsertIsSentAndLeavesACachedCopyOnThePhone() async throws {
        let db = try FieldDatabase()
        try await db.saveQueueRow(row("f1"))
        let api = FakeWriteAPI()
        let r = try await drain(db, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(r.remaining, 0)
        XCTAssertEqual(api.inserts, ["f1"])
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertTrue(rows.isEmpty)
        let cached = try await db.feature(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1")
        let feature = try XCTUnwrap(cached.flatMap { JSONValue.parse($0.featureJson) })
        XCTAssertEqual(feature["properties"]?["_global_id"]?.stringValue, "f1")
        XCTAssertEqual(feature["properties"]?["_created_by"]?.stringValue, "u1")
    }

    /// The map reads the queue and the cache separately. While the drain waits on the portal for the server's copy, the
    /// sent feature has to be in one of them, never neither: a map reload at that moment would draw nothing.
    func testASentInsertIsNeverInNeitherTheQueueNorTheCache() async throws {
        let db = try FieldDatabase()
        try await db.saveQueueRow(row("f1"))
        let api = FakeWriteAPI()
        api.landed = true
        var seen: [(queued: Bool, cached: Bool)] = []
        api.onLookup = {
            let queued = ((try? await db.queuedRows(collectionId: "c1")) ?? []).contains { $0.globalId == "f1" }
            let cached = (try? await db.feature(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1")) != nil
            seen.append((queued, cached))
        }
        _ = try await drain(db, api)
        XCTAssertFalse(seen.isEmpty)
        XCTAssertTrue(seen.allSatisfy { $0.queued || $0.cached }, "the feature was in neither the queue nor the cache")
    }

    private func child(_ id: String, parent: String) -> QueueRecord {
        var r = row(id)
        r.layerKey = "visits"
        r.geometryJson = nil
        r.propertiesJson = #"{"site":"\#(parent)"}"#
        r.queuedAt = "2026-12-06T10:00:05.000Z"
        return r
    }

    private func linkRow(_ db: FieldDatabase) async throws {
        let link = RelatedLink(dataLayerId: "dl", childLayerKey: "visits", parentLayerKey: "pts", fkColumn: "site", recordName: "Visit", label: "Visits")
        try await db.upsert(FormRecord(id: RelatedLinks.key("c1"), schemaJson: RelatedLinks.encode([link]), requiredEngineVersion: nil, cachedAt: "t"))
    }

    func testAChildGoesAfterItsParentInTheSamePass() async throws {
        let db = try FieldDatabase()
        try await linkRow(db)
        try await db.saveQueueRow(row("site1"))
        try await db.saveQueueRow(child("v1", parent: "site1"))
        let api = FakeWriteAPI()
        let r = try await drain(db, api)
        XCTAssertEqual(api.inserts, ["site1", "v1"])
        XCTAssertEqual(r.remaining, 0)
    }

    func testAChildWaitsWhileItsParentIsStillInTheQueue() async throws {
        let db = try FieldDatabase()
        try await linkRow(db)
        try await db.saveQueueRow(row("site1"))
        try await db.saveQueueRow(child("v1", parent: "site1"))
        let api = FakeWriteAPI()
        api.insertError = PortalError.server(status: 503, message: "busy")
        let r = try await drain(db, api)
        XCTAssertEqual(api.inserts, ["site1"], "the child is not sent while its parent is not on the portal")
        XCTAssertEqual(r.remaining, 2)
        let kept = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(kept.first { $0.globalId == "v1" }?.syncStatus, "pending", "waiting is not a failure")
    }

    @MainActor
    func testTheOutboxMarksAChildThatWaitsForItsParentWhateverItsStatus() async throws {
        let db = try FieldDatabase()
        try await linkRow(db)
        try await db.saveQueueRow(row("site1"))
        var held = child("v1", parent: "site1")
        held.syncStatus = "failed"
        try await db.saveQueueRow(held)
        try await db.saveQueueRow(child("v2", parent: "onPortal"))
        let model = OutboxViewModel(db: db, engine: try engine(), scope: { self.scope }, sync: { _ in nil })
        await model.load()
        XCTAssertEqual(model.rows.first { $0.shortId == "v1".suffix(6) }?.waitsForParent, true)
        XCTAssertEqual(model.rows.first { $0.shortId == "v2".suffix(6) }?.waitsForParent, false)
        XCTAssertEqual(model.rows.first { $0.shortId == "site1".suffix(6) }?.waitsForParent, false)
    }

    func testAChildOfAParentAlreadyOnThePortalIsSent() async throws {
        let db = try FieldDatabase()
        try await linkRow(db)
        try await db.saveQueueRow(child("v1", parent: "site-on-portal"))
        let api = FakeWriteAPI()
        _ = try await drain(db, api)
        XCTAssertEqual(api.inserts, ["v1"])
    }

    func testNoAnswerPutsTheRowBackWithoutCountingAnAttempt() async throws {
        let db = try FieldDatabase()
        try await db.saveQueueRow(row("f1"))
        let api = FakeWriteAPI()
        api.insertError = URLError(.notConnectedToInternet)
        let r = try await drain(db, api)
        XCTAssertEqual(r.synced, 0)
        XCTAssertEqual(r.remaining, 1)
        let kept = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(kept[0].syncStatus, "pending")
        XCTAssertNil(kept[0].retryCount, "an outage does not climb the retry ladder")
        XCTAssertTrue(kept[0].mayHaveReachedServer, "the request may have landed with only the answer lost")
        XCTAssertEqual(OutboxReason(json: kept[0].failureJson)?.code, "sync.networkUnavailableDetail")
    }

    func testARefusalForGoodParksTheRowForAPerson() async throws {
        let db = try FieldDatabase()
        try await db.saveQueueRow(row("f1"))
        let api = FakeWriteAPI()
        api.insertError = PortalError.validation(status: 422, message: "bad value")
        let r = try await drain(db, api)
        XCTAssertEqual(r.rejected, 1)
        let kept = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(kept[0].syncStatus, "rejected")
        XCTAssertEqual(kept[0].retryCount, 1)
        XCTAssertEqual(OutboxReason(json: kept[0].failureJson)?.text, "bad value")
    }

    func testAWriteRefusedForAViewOnlyLayerIsKeptWithItsReasonAndRetryPutsItBackInLine() async throws {
        let db = try FieldDatabase()
        try await db.saveQueueRow(row("f1"))
        let api = FakeWriteAPI()
        api.insertError = PortalError.forStatus(403, message: "This layer is view only in this collection.", retryAfter: nil)
        let r = try await drain(db, api)
        XCTAssertEqual(r.rejected, 1)
        let kept = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(kept.count, 1, "the record stays on the phone")
        XCTAssertEqual(kept[0].syncStatus, "rejected")
        XCTAssertEqual(AppModel.refusalSentence(kept[0].failureJson), "This layer is view only in this collection.")
        // Retry puts the record back in line, with the refusal cleared.
        let back = try await db.requeueRow(collectionId: "c1", id: kept[0].id)
        XCTAssertTrue(back)
        let waiting = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(waiting[0].syncStatus, "pending")
        XCTAssertNil(waiting[0].failureJson)
        // The portal now allows it: the next send takes the record.
        api.insertError = nil
        let again = try await drain(db, api, manual: true)
        let left = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(again.synced, 1, "result \(again), rows \(left.map { ($0.syncStatus, $0.retryCount ?? -1, $0.failureJson ?? "-") }), inserts \(api.inserts), lookups \(api.lookups)")
    }

    func testAServerErrorIsRetriedLaterAndTheBackoffHoldsItBackUntilSyncNow() async throws {
        let db = try FieldDatabase()
        try await db.saveQueueRow(row("f1"))
        let api = FakeWriteAPI()
        api.insertError = PortalError.server(status: 503, message: "busy")
        let first = try await drain(db, api)
        XCTAssertEqual(first.failed, 1)
        let kept = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(kept[0].syncStatus, "failed")
        let again = try await drain(db, api)
        XCTAssertEqual(again.processed, 0, "inside the backoff window nothing is sent")
        api.insertError = nil
        let manual = try await drain(db, api, manual: true)
        XCTAssertEqual(manual.synced, 1, "Sync now ignores the backoff")
    }

    func testAnInsertThatMayHaveLandedIsLookedUpBeforeItIsSentAgain() async throws {
        let db = try FieldDatabase()
        try await db.saveQueueRow(row("f1", marked: true))
        let api = FakeWriteAPI()
        api.landed = true
        let r = try await drain(db, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertTrue(api.inserts.isEmpty, "no second create")
        let rows = try await db.queuedRows(collectionId: "c1")
        XCTAssertTrue(rows.isEmpty)
    }

    func testAMarkedInsertThatNeverLandedIsSent() async throws {
        let db = try FieldDatabase()
        try await db.saveQueueRow(row("f1", marked: true))
        let api = FakeWriteAPI()
        let r = try await drain(db, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(api.inserts, ["f1"])
    }

    func testAnotherAccountsOrAnotherPortalsRowsAreNeverSent() async throws {
        let db = try FieldDatabase()
        try await db.saveQueueRow(row("mine"))
        try await db.saveQueueRow(row("theirs", owner: "u2"))
        try await db.saveQueueRow(row("elsewhere", portal: "https://other.test/api"))
        let api = FakeWriteAPI()
        let r = try await drain(db, api)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(api.inserts, ["mine"])
        let left = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(Set(left.map(\.globalId)), ["theirs", "elsewhere"])
    }

    func testTheDrainStopsWhenTheSessionMovedToAnotherAccount() async throws {
        let db = try FieldDatabase()
        try await db.saveQueueRow(row("f1"))
        let api = FakeWriteAPI()
        let r = try await drain(db, api, sessionOK: false)
        XCTAssertEqual(r.processed, 0)
        XCTAssertTrue(api.inserts.isEmpty)
    }

    func testTwoDrainsCannotBothTakeTheSameRow() async throws {
        let db = try FieldDatabase()
        let r = row("f1")
        try await db.saveQueueRow(r)
        let first = try await db.claimQueueRow(collectionId: "c1", id: r.id, expectedStatus: "pending", expectedAttemptAt: nil, attemptAt: "t1")
        let second = try await db.claimQueueRow(collectionId: "c1", id: r.id, expectedStatus: "pending", expectedAttemptAt: nil, attemptAt: "t2")
        XCTAssertTrue(first)
        XCTAssertFalse(second)
    }

    @MainActor
    func testRetryAndDiscardOnTheOutbox() async throws {
        let db = try FieldDatabase()
        var refused = row("f1", status: "rejected", retries: 2)
        refused.failureJson = QueueDrain.message("sync.serverRefused", ["serverMessage": "no"]).jsonString
        try await db.saveQueueRow(refused)
        var failed = row("f2", status: "failed", retries: 1)
        failed.failureJson = nil
        try await db.saveQueueRow(failed)
        let model = OutboxViewModel(db: db, scope: { self.scope }, sync: { _ in nil })
        await model.load()
        let rows = model.rows
        XCTAssertEqual(rows.count, 2)
        let needs = try XCTUnwrap(rows.first { $0.status == .needsYou })
        await model.discardTapped(needs)
        let stillThere = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(stillThere.count, 2, "the first tap only arms it")
        await model.discardTapped(needs)
        let afterDiscard = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(afterDiscard.map(\.globalId), ["f2"])
        let f = try XCTUnwrap(model.rows.first)
        await model.retry(f)
        let back = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(back[0].syncStatus, "pending")
        XCTAssertNil(back[0].retryCount)
    }

    @MainActor
    func testRetryStartsAPassTheRowDoesNotWaitForBackoff() async throws {
        let db = try FieldDatabase()
        var failed = row("f2", status: "failed", retries: 3)
        failed.failureJson = nil
        try await db.saveQueueRow(failed)
        var asked: [Bool] = []
        let model = OutboxViewModel(db: db, scope: { self.scope }, sync: { manual in asked.append(manual); return nil })
        await model.load()
        let r = try XCTUnwrap(model.rows.first)
        await model.retry(r)
        XCTAssertEqual(asked, [true], "Retry sends at once, as a person's own press")
    }

    func testTheCachedCopyUsesTheServersWhenItHasOne() throws {
        let server = JSONValue.parse(#"{"type":"Feature","id":"x","geometry":null,"properties":{"_observation_id":"o9"}}"#)
        let a = QueueDrain.cachedCopy(globalId: "x", geometry: .null, sent: .object([:]), server: server, userId: "u1", now: Date())
        XCTAssertEqual(a["properties"]?["_observation_id"]?.stringValue, "o9")
        XCTAssertEqual(a["properties"]?["_global_id"]?.stringValue, "x")
    }

    // MARK: queued attachment deletes

    private func queuedDelete(_ id: String = "att1", owner: String = "u1") -> AttachmentDeleteRecord {
        AttachmentDeleteRecord(id: id, collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "g1", fileName: "a.jpg", mimeType: "image/jpeg",
                               queuedAt: "2026-12-10T10:00:00.000Z", ownerUserId: owner, portal: scope.portal)
    }

    func testAQueuedAttachmentDeleteIsSentAndForgotten() async throws {
        let db = try FieldDatabase()
        try await db.enqueueAttachmentDelete(queuedDelete())
        try await db.enqueueAttachmentDelete(queuedDelete())
        let queued = try await db.attachmentDeletes(collectionId: "c1")
        XCTAssertEqual(queued.count, 1, "deleting the same attachment twice is one request")
        let api = FakeWriteAPI()
        let r = try await drain(db, api)
        XCTAssertEqual(api.deletedAttachments, ["c1/att1"])
        let left = try await db.attachmentDeletes(collectionId: "c1")
        XCTAssertTrue(left.isEmpty)
        XCTAssertEqual(r.remaining, 0)
    }

    func testAnAttachmentTheServerAlreadyLostCountsAsDeleted() async throws {
        let db = try FieldDatabase()
        try await db.enqueueAttachmentDelete(queuedDelete())
        let api = FakeWriteAPI()
        api.deleteError = PortalError.notFound(message: "gone")
        _ = try await drain(db, api)
        let left = try await db.attachmentDeletes(collectionId: "c1")
        XCTAssertTrue(left.isEmpty, "404 is done")
    }

    func testARefusedAttachmentDeleteIsParkedWithTheServersSentence() async throws {
        let db = try FieldDatabase()
        try await db.enqueueAttachmentDelete(queuedDelete())
        let api = FakeWriteAPI()
        api.deleteError = PortalError.forStatus(403, message: "The own-edit window is closed", retryAfter: nil)
        let r = try await drain(db, api)
        let left = try await db.attachmentDeletes(collectionId: "c1")
        XCTAssertEqual(left.first?.state, BlobStates.rejected)
        XCTAssertEqual(AppModel.refusalSentence(left.first?.failureJson), "The own-edit window is closed")
        XCTAssertEqual(r.remaining, 0, "a parked delete is not waiting to go")
        // It is not sent again.
        _ = try await drain(db, api, manual: true)
        XCTAssertEqual(api.deletedAttachments.count, 1)
    }

    func testAnAttachmentDeleteWithNoAnswerStaysQueued() async throws {
        let db = try FieldDatabase()
        try await db.enqueueAttachmentDelete(queuedDelete())
        let api = FakeWriteAPI()
        api.deleteError = URLError(.notConnectedToInternet)
        let r = try await drain(db, api)
        let left = try await db.attachmentDeletes(collectionId: "c1")
        XCTAssertEqual(left.first?.state, BlobStates.pending)
        XCTAssertEqual(left.first?.retryCount, 0, "no answer does not climb the ladder")
        XCTAssertEqual(r.remaining, 1)
    }

    func testAnotherAccountsAttachmentDeleteIsNotSent() async throws {
        let db = try FieldDatabase()
        try await db.enqueueAttachmentDelete(queuedDelete(owner: "someone-else"))
        let api = FakeWriteAPI()
        _ = try await drain(db, api)
        XCTAssertTrue(api.deletedAttachments.isEmpty)
    }

    func testAQueuedDeleteForASyncedRecordIsStillVisited() async throws {
        let db = try FieldDatabase()
        try await db.enqueueAttachmentDelete(queuedDelete())
        let queuedRows = try await db.queuedCollectionIds()
        XCTAssertTrue(queuedRows.isEmpty, "no queued record: the old list of collections would skip it")
        let ids = try await db.collectionIdsWithWork()
        XCTAssertEqual(ids, ["c1"])
        try await db.settleAttachmentDelete(id: "att1", state: BlobStates.rejected, retryCount: 1, failureJson: nil, attemptAt: nil)
        let afterRefusal = try await db.collectionIdsWithWork()
        XCTAssertTrue(afterRefusal.isEmpty, "a parked delete is not work")
    }

    func testAPictureBeingSentIsNotDeletedLocally() async throws {
        let db = try FieldDatabase()
        var blob = BlobRecord(id: "b1", collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "g1", fieldKey: nil, fileName: "a.jpg",
                              mimeType: "image/jpeg", sizeBytes: 3, capturedAt: "2026-12-10T10:00:00.000Z", ownerUserId: "u1", portal: scope.portal,
                              state: BlobStates.uploading)
        try await db.saveBlob(blob)
        let refused = try await db.deleteBlobRowUnlessSending(id: "b1")
        XCTAssertFalse(refused, "a drain has it")
        blob.id = "b2"
        blob.state = BlobStates.pending
        try await db.saveBlob(blob)
        let went = try await db.deleteBlobRowUnlessSending(id: "b2")
        XCTAssertTrue(went)
        let missing = try await db.deleteBlobRowUnlessSending(id: "b2")
        XCTAssertFalse(missing, "already gone")
    }

    func testALayerPictureWaitingToGoMakesItsCollectionDrainable() async throws {
        let db = try FieldDatabase()
        let waiting = BlobRecord(id: "b1", collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "g1", fieldKey: nil, fileName: "a.jpg",
                                 mimeType: "image/jpeg", sizeBytes: 3, capturedAt: "2026-12-10T10:00:00.000Z", ownerUserId: "u1", portal: scope.portal,
                                 state: BlobStates.pending)
        try await db.saveBlob(waiting)
        let ids = try await db.collectionIdsWithWork()
        XCTAssertEqual(ids, ["c1"], "a photos-only edit queues no record but still has to be sent")
    }
}
