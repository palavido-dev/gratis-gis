// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

private final class PhotoAPI: FeatureWriteAPI {
    var presignError: Error?
    var addError: Error?
    private(set) var inserts: [String] = []
    private(set) var added: [JSONValue] = []

    func insertFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String,
                       geometry: JSONValue?, properties: JSONValue) async throws {
        inserts.append(globalId)
    }
    func featuresByEntity(dataLayerId: String, layerKey: String, collectionId: String, globalId: String) async throws -> Data {
        throw PortalError.notFound(message: "none")
    }
    func presignUpload(contentType: String, sizeBytes: Int64) async throws -> PresignedUpload {
        if let presignError { throw presignError }
        return PresignedUpload(uploadUrl: "https://storage.test/put", key: "feature-attachment/k.jpg", publicUrl: "https://storage.test/k.jpg", maxBytes: nil)
    }
    func putPresigned(uploadUrl: String, data: Data, contentType: String) async throws {}
    func addFormPhotos(dataLayerId: String, layerKey: String, collectionId: String, globalId: String, answers: JSONValue) async throws -> Data? {
        if let addError { throw addError }
        added.append(answers)
        return nil
    }
}

@MainActor
final class FormPhotosAfterRecordTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")
    private var tmp: URL!

    override func setUp() async throws {
        tmp = FileManager.default.temporaryDirectory.appendingPathComponent("fpar-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
    }

    private func world(photosAfterRecord: Bool, canEdit: Bool = false) async throws -> (FieldDatabase, BlobStore, BlobRecord) {
        let db = try FieldDatabase()
        try await db.upsert(CollectionRecord(id: "c1", title: "C", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: scope.userId, portal: scope.portal))
        try await db.upsert(LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                        fieldsJson: "[]", schemaHash: "h1", editingPolicy: "open", addable: true, boundFormItemId: "f1"))
        let access = CollectionFieldAccess(layers: [LayerFieldAccess(dataLayerId: "dl", layerKey: "pts", canAdd: true, canEdit: canEdit, canDelete: false, editRows: "own")],
                                           photosAfterRecord: photosAfterRecord)
        try await db.upsert(FormRecord(id: CollectionFieldAccess.key("c1"), schemaJson: access.encoded, requiredEngineVersion: nil, cachedAt: "t"))
        try await db.saveQueueRow(QueueRecord(
            id: "q1", collectionId: "c1", op: "insert", dataLayerId: "dl", layerKey: "pts", globalId: "f1",
            geometryJson: #"{"type":"Point","coordinates":[1,2]}"#, propertiesJson: #"{"name":"A"}"#, queuedAt: "2026-12-19T10:00:00.000Z",
            schemaHash: "h", syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: "u1",
            baseObservationId: nil, conflictCurrentJson: nil, portal: scope.portal, mayHaveReachedServer: false))
        let store = BlobStore(supportDir: tmp, db: db)
        let shot = try await store.save(BlobRecord(id: UUID().uuidString, collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1",
                                                   fieldKey: "pics", fileName: "shot.jpg", mimeType: "image/jpeg", sizeBytes: 3,
                                                   capturedAt: "2026-12-19T09:00:00.000Z", ownerUserId: "u1", portal: scope.portal,
                                                   state: BlobStates.pending), data: Data([1, 2, 3]))
        return (db, store, shot)
    }

    private func drain(_ db: FieldDatabase, _ store: BlobStore, _ api: PhotoAPI) async throws -> SyncResult {
        try await QueueDrain(db: db, engine: FieldEngineDrain(engine: try FieldEngine.load(from: Bundle(for: FieldEngine.self))), api: api, blobs: store)
            .drain(collectionId: "c1", scope: scope, manual: true)
    }

    func testTheRecordGoesFirstAndASlowPhotoDoesNotKeepItOff() async throws {
        let (db, store, shot) = try await world(photosAfterRecord: true)
        let api = PhotoAPI()
        api.presignError = URLError(.notConnectedToInternet)
        let r = try await drain(db, store, api)
        XCTAssertEqual(api.inserts, ["f1"], "the record was sent although its photo could not be")
        XCTAssertEqual(r.synced, 1)
        let left = try await db.blob(id: shot.id)
        XCTAssertNotNil(left, "the photo waits for the next pass")
    }

    func testAnAddOnlyCollectionSendsPhotosAfterTheRecordThroughThePhotosRoute() async throws {
        let (db, store, shot) = try await world(photosAfterRecord: true, canEdit: false)
        let api = PhotoAPI()
        _ = try await drain(db, store, api)
        XCTAssertEqual(api.inserts, ["f1"])
        XCTAssertEqual(api.added.count, 1)
        XCTAssertNotNil(api.added.first?["pics"])
        let gone = try await db.blob(id: shot.id)
        XCTAssertNil(gone, "deleted only after the portal took it")
    }

    func testAPortalThatCannotAppendKeepsPhotosFirstForAnAddOnlyCollection() async throws {
        let (db, store, _) = try await world(photosAfterRecord: false, canEdit: false)
        let api = PhotoAPI()
        api.presignError = URLError(.notConnectedToInternet)
        _ = try await drain(db, store, api)
        XCTAssertTrue(api.inserts.isEmpty, "an older portal cannot take photos later, so the photo still goes first")
    }

    func testAMissingRecordKeepsThePhotoAndShowsItAsRefused() async throws {
        let (db, store, shot) = try await world(photosAfterRecord: true)
        let api = PhotoAPI()
        api.addError = PortalError.notFound(message: "gone")
        let r = try await drain(db, store, api)
        XCTAssertEqual(r.rejected, 1)
        let kept = try await db.blob(id: shot.id)
        XCTAssertEqual(kept?.state, BlobStates.rejected)
    }
}
