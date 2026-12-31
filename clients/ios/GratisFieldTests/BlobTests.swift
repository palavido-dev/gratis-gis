// SPDX-License-Identifier: AGPL-3.0-or-later
import UIKit
import XCTest
@testable import GratisField

private final class PhotoAPI: FeatureWriteAPI {
    var presignError: Error?
    var landed = false
    private(set) var uploads = 0
    private(set) var inserts: [JSONValue] = []

    func insertFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String,
                       geometry: JSONValue?, properties: JSONValue) async throws { inserts.append(properties) }

    func featuresByEntity(dataLayerId: String, layerKey: String, collectionId: String, globalId: String) async throws -> Data {
        if landed { return Data(#"{"features":[{"type":"Feature","id":"f1","geometry":null,"properties":{}}]}"#.utf8) }
        throw PortalError.notFound(message: "none")
    }

    func presignUpload(contentType: String, sizeBytes: Int64) async throws -> PresignedUpload {
        if let presignError { throw presignError }
        return PresignedUpload(uploadUrl: "https://storage.test/put", key: "feature-attachment/abc.jpg", publicUrl: "https://storage.test/abc.jpg", maxBytes: nil)
    }

    func putPresigned(uploadUrl: String, data: Data, contentType: String) async throws { uploads += 1 }

    var patchError: Error?
    private(set) var patches: [JSONValue] = []

    func patchFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String, properties: JSONValue,
                      geometry: JSONValue?, baseObservationId: String?, checkOnly: Bool) async throws -> Data? {
        if checkOnly { return nil }
        if let patchError { throw patchError }
        patches.append(properties)
        return nil
    }
}

@MainActor
final class BlobTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")
    private var tmp: URL!

    override func setUp() async throws {
        tmp = FileManager.default.temporaryDirectory.appendingPathComponent("blobs-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)
    }

    private func engine() throws -> FieldEngine { try FieldEngine.load(from: Bundle(for: FieldEngine.self)) }

    private func picture(_ w: Int, _ h: Int) -> Data {
        UIGraphicsImageRenderer(size: CGSize(width: w, height: h)).image { c in
            UIColor.red.setFill()
            c.fill(CGRect(x: 0, y: 0, width: w, height: h))
        }.pngData()!
    }

    func testAPictureIsKeptSmallJpegAndUpright() throws {
        let jpeg = try XCTUnwrap(PhotoProcessing.jpeg(from: picture(4000, 2000), maxEdge: 1000))
        let image = try XCTUnwrap(UIImage(data: jpeg))
        XCTAssertEqual(max(image.size.width * image.scale, image.size.height * image.scale), 1000, accuracy: 1)
        XCTAssertNil(PhotoProcessing.jpeg(from: Data("not an image".utf8)))
    }

    private func world(photoRequired: Bool = true) async throws -> (FieldDatabase, CollectionRecord, LayerRecord, BlobStore) {
        let db = try FieldDatabase()
        let collection = CollectionRecord(id: "c1", title: "C", mapId: "m", dataJson: "{}", downloadedAt: "t", ownerUserId: scope.userId, portal: scope.portal)
        let layer = LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", label: "Points", geometryType: "Point",
                                fieldsJson: "[]", schemaHash: "h1", editingPolicy: "open", addable: true, boundFormItemId: "f1")
        try await db.upsert(collection)
        try await db.upsert(layer)
        let form = """
        {"schemaVersion":1,"id":"f1","title":"T","questions":[
          {"id":"name","type":"text","label":"Name"},
          {"id":"pics","type":"photo","label":"Pics","required":\(photoRequired)}]}
        """
        try await db.upsert(FormRecord(id: "f1", schemaJson: form, requiredEngineVersion: nil, cachedAt: "t"))
        return (db, collection, layer, BlobStore(supportDir: tmp, db: db))
    }

    private func setup(_ c: CollectionRecord, _ l: LayerRecord) -> FormCaptureSetup {
        FormCaptureSetup(collection: c, layer: l, scope: scope, featureId: "f1",
                         geometry: Geometries.geoJSON(.point, [LatLon(lat: 33.5, lon: -117.2)]), fix: nil)
    }

    func testAPhotoAnswersTheQuestionAndIsReleasedWhenTheFormIsSubmitted() async throws {
        let (db, c, l, store) = try await world()
        let m = try await FormCaptureModel.prepare(setup(c, l), db: db, engine: try engine(), blobs: store)
        let first = await m.submit()
        XCTAssertFalse(first, "a required photo question with no photo is not valid")
        let support = try XCTUnwrap(m.photos)
        let added = try await support.add(questionKey: "pics", image: picture(300, 200))
        XCTAssertEqual(added.record.state, "held")
        XCTAssertEqual(added.record.mimeType, "image/jpeg")
        XCTAssertNotNil(store.data(added.record.id))
        m.controller.setBlobs("pics", ids: [added.record.id], facts: ["\(added.record.id)": added.facts])
        let ok = await m.submit()
        XCTAssertTrue(ok)
        let blob = try await db.blob(id: added.record.id)
        XCTAssertEqual(blob?.state, "pending", "released with the insert, in the same step")
        let queued = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(queued.count, 1)
        XCTAssertFalse(queued[0].propertiesJson?.contains(added.record.id) ?? true, "the answer is the file, not a column")
    }

    func testAFileOverTheQuestionsLimitIsRefusedAndNothingIsKept() async throws {
        let (db, c, l, store) = try await world()
        let m = try await FormCaptureModel.prepare(setup(c, l), db: db, engine: try engine(), blobs: store)
        let support = try XCTUnwrap(m.photos)
        do {
            _ = try await support.addFile(questionKey: "pics", data: Data(count: 2048), fileName: "big.pdf", mimeType: "application/pdf", limit: 1024)
            XCTFail("2 KB is over a 1 KB limit")
        } catch let e as FileTooLargeError {
            XCTAssertEqual(e.limitBytes, 1024)
            XCTAssertTrue(e.localizedDescription.contains("1 KB"))
        }
        let kept = try await db.blobs(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1")
        XCTAssertTrue(kept.isEmpty)
        let ok = try await support.addFile(questionKey: "pics", data: Data(count: 100), fileName: "a.pdf", mimeType: "application/pdf", limit: nil)
        XCTAssertEqual(ok.facts.sizeBytes, 100)
        XCTAssertEqual(ok.facts.mimeType, "application/pdf")
    }

    func testACameraPhotoCarriesItsFixAndTimeInExifAndALibraryPickKeepsItsOwn() async throws {
        let (db, c, l, store) = try await world()
        let m = try await FormCaptureModel.prepare(setup(c, l), db: db, engine: try engine(), blobs: store)
        let support = try XCTUnwrap(m.photos)
        let fix = GpsFix(lat: 33.5, lon: -117.25, accuracyM: 4.2, fixAtMs: 0, elapsedMs: 0)
        let at = Date(timeIntervalSince1970: 1_796_000_000)
        let shot = try await support.add(questionKey: "pics", image: picture(300, 200), source: .camera(fix: fix, takenAt: at))
        let meta = PhotoProcessing.metadata(in: try XCTUnwrap(store.data(shot.record.id)))
        XCTAssertEqual(try XCTUnwrap(meta.lat), 33.5, accuracy: 0.0001)
        XCTAssertEqual(try XCTUnwrap(meta.lon), -117.25, accuracy: 0.0001, "west is negative again after the round trip")
        XCTAssertEqual(meta.takenAt, Date(timeIntervalSince1970: at.timeIntervalSince1970.rounded(.down)))
        XCTAssertTrue(shot.record.fileName.hasPrefix("photo-"))
        XCTAssertTrue(shot.record.fileName.hasSuffix(".jpg"))
        let noFix = try await support.add(questionKey: "pics", image: picture(300, 200), source: .camera(fix: nil, takenAt: at))
        XCTAssertNil(PhotoProcessing.metadata(in: try XCTUnwrap(store.data(noFix.record.id))).lat, "no fix, no position claimed")
        // A picture that already has a time and position (a library pick) keeps them.
        let own = try XCTUnwrap(PhotoProcessing.jpeg(from: picture(300, 200), metadata: PhotoMetadata(lat: -12.5, lon: 40.25, takenAt: at)))
        let picked = try await support.add(questionKey: "pics", image: own)
        let kept = PhotoProcessing.metadata(in: try XCTUnwrap(store.data(picked.record.id)))
        XCTAssertEqual(try XCTUnwrap(kept.lat), -12.5, accuracy: 0.0001)
        XCTAssertEqual(try XCTUnwrap(kept.lon), 40.25, accuracy: 0.0001)
    }

    func testOnlyAPreciseLiveFixReachesAPhoto() {
        let now: Int64 = 100_000
        let fresh = GpsFix(lat: 1, lon: 2, accuracyM: 5, fixAtMs: 0, elapsedMs: now - 2_000)
        let old = GpsFix(lat: 1, lon: 2, accuracyM: 5, fixAtMs: 0, elapsedMs: now - 20_000)
        XCTAssertEqual(PhotoSupport.usableFix(fresh, permission: .granted, nowElapsedMs: now), fresh)
        XCTAssertNil(PhotoSupport.usableFix(old, permission: .granted, nowElapsedMs: now), "too old")
        XCTAssertNil(PhotoSupport.usableFix(fresh, permission: .approximateOnly, nowElapsedMs: now), "a coarse fix can be kilometres off")
        XCTAssertNil(PhotoSupport.usableFix(fresh, permission: .denied, nowElapsedMs: now))
        XCTAssertNil(PhotoSupport.usableFix(nil, permission: .granted, nowElapsedMs: now))
    }

    func testAStampPutsTimeAndPositionOnThePicture() throws {
        let fix = GpsFix(lat: 33.5, lon: -117.25, accuracyM: 4.2, fixAtMs: 0, elapsedMs: 0)
        let lines = PhotoStamp.lines(capturedAt: Date(timeIntervalSince1970: 0), fix: fix)
        XCTAssertEqual(lines, ["1970-01-01 00:00:00 UTC", "33.500000, -117.250000", "±4 m"])
        XCTAssertEqual(PhotoStamp.lines(capturedAt: Date(timeIntervalSince1970: 0), fix: nil).count, 1)
        let plain = try XCTUnwrap(PhotoProcessing.jpeg(from: picture(400, 300), metadata: PhotoMetadata()))
        let burned = try XCTUnwrap(PhotoProcessing.jpeg(from: picture(400, 300), metadata: PhotoMetadata(), stampLines: lines))
        XCTAssertNotEqual(plain, burned)
        let size = try XCTUnwrap(PhotoProcessing.downsample(data: burned, maxEdge: 400))
        XCTAssertEqual(size.width, 400, "the band is drawn on the picture, which keeps its size")
    }

    func testTheCameraTurnsTheDeviceOrientationIntoThePicturesOwn() {
        XCTAssertEqual(CameraModel.orientation(.portrait), .portrait)
        XCTAssertEqual(CameraModel.orientation(.landscapeLeft), .landscapeRight)
        XCTAssertEqual(CameraModel.orientation(.landscapeRight), .landscapeLeft)
        XCTAssertEqual(CameraModel.orientation(.faceUp), .portrait)
    }

    func testBarcodeFormatsMapToTheSystemsTypes() {
        XCTAssertEqual(BarcodeFormats.types(for: ["qr"]), [.qr])
        XCTAssertEqual(Set(BarcodeFormats.types(for: ["EAN13", "qr", "nonsense"])), [.ean13, .qr])
        XCTAssertTrue(BarcodeFormats.types(for: []).contains(.code128), "no list reads any of the common ones")
        XCTAssertEqual(BarcodeFormats.types(for: ["codabar"]), [.codabar])
        XCTAssertEqual(Set(BarcodeFormats.types(for: ["itf"])), [.interleaved2of5, .itf14])
        XCTAssertTrue(BarcodeFormats.types(for: []).contains(.codabar))
        XCTAssertTrue(BarcodeFormats.types(for: []).contains(.interleaved2of5))
    }

    func testUpcAComesBackAsTwelveDigitsWhenAllowed() {
        XCTAssertEqual(BarcodeFormats.normalised("0123456789012", type: .ean13, formats: []), "123456789012")
        XCTAssertEqual(BarcodeFormats.normalised("0123456789012", type: .ean13, formats: ["UPCA"]), "123456789012")
        XCTAssertEqual(BarcodeFormats.normalised("0123456789012", type: .ean13, formats: ["ean13"]), "0123456789012")
        XCTAssertEqual(BarcodeFormats.normalised("1234567890128", type: .ean13, formats: []), "1234567890128")
        XCTAssertEqual(BarcodeFormats.normalised("0123456789012", type: .code128, formats: []), "0123456789012")
    }

    func testAcceptFilterBecomesPickerTypes() {
        XCTAssertEqual(FileAcceptFilter.types(nil), [.item])
        XCTAssertEqual(FileAcceptFilter.types("  "), [.item])
        XCTAssertEqual(FileAcceptFilter.types(".pdf, image/*"), [.pdf, .image])
        XCTAssertEqual(FileAcceptFilter.types(".pdf,.notarealext"), [.item])
        XCTAssertEqual(PhotoSupport.fileLimit(nil), PhotoSupport.maxFileBytes)
        XCTAssertEqual(PhotoSupport.fileLimit(1024), 1024)
        XCTAssertEqual(PhotoSupport.fileLimit(PhotoSupport.maxFileBytes * 2), PhotoSupport.maxFileBytes)
    }

    func testDiscardingAFormThrowsItsPhotosAway() async throws {
        let (db, c, l, store) = try await world()
        let m = try await FormCaptureModel.prepare(setup(c, l), db: db, engine: try engine(), blobs: store)
        let added = try await XCTUnwrap(m.photos).add(questionKey: "pics", image: picture(100, 100))
        await m.discard()
        let gone = try await db.blob(id: added.record.id)
        XCTAssertNil(gone)
        XCTAssertNil(store.data(added.record.id))
    }

    private func queued(_ db: FieldDatabase, marked: Bool = false) async throws {
        try await db.saveQueueRow(QueueRecord(
            id: "q1", collectionId: "c1", op: "insert", dataLayerId: "dl", layerKey: "pts", globalId: "f1",
            geometryJson: #"{"type":"Point","coordinates":[1,2]}"#, propertiesJson: #"{"name":"A"}"#, queuedAt: "2026-12-06T10:00:00.000Z",
            schemaHash: "h", syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: "u1",
            baseObservationId: nil, conflictCurrentJson: nil, portal: scope.portal, mayHaveReachedServer: marked))
    }

    private func held(_ store: BlobStore, state: String = "pending") async throws -> BlobRecord {
        let row = BlobRecord(id: UUID().uuidString, collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1", fieldKey: "pics",
                             fileName: "photo.jpg", mimeType: "image/jpeg", sizeBytes: 3, capturedAt: "2026-12-06T09:00:00.000Z",
                             ownerUserId: "u1", portal: scope.portal, state: state)
        return try await store.save(row, data: Data([1, 2, 3]))
    }

    func testTheFormsPhotosGoUpWithTheInsertAndAreDeletedAfterwards() async throws {
        let (db, _, _, store) = try await world()
        let photo = try await held(store)
        try await queued(db)
        let api = PhotoAPI()
        let r = try await QueueDrain(db: db, engine: FieldEngineDrain(engine: try engine()), api: api, blobs: store).drain(collectionId: "c1", scope: scope, manual: false)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(api.uploads, 1)
        let sent = try XCTUnwrap(api.inserts.first)
        XCTAssertEqual(sent["name"]?.stringValue, "A")
        guard case .array(let list)? = sent["pics"] else { return XCTFail("the question's answer is the uploaded descriptors") }
        XCTAssertEqual(list.first?["key"]?.stringValue, "feature-attachment/abc.jpg")
        XCTAssertEqual(list.first?["name"]?.stringValue, "photo.jpg")
        let gone = try await db.blob(id: photo.id)
        XCTAssertNil(gone)
        XCTAssertNil(store.data(photo.id))
    }

    private func descriptor(_ key: String) -> JSONValue {
        .object(["name": .string(key), "mimeType": .string("image/jpeg"), "sizeBytes": .number(1), "url": .string("https://storage.test/\(key)"), "key": .string(key)])
    }

    private func queuedUpdate(_ db: FieldDatabase, properties: JSONValue) async throws {
        try await db.saveQueueRow(QueueRecord(
            id: "q2", collectionId: "c1", op: "update", dataLayerId: "dl", layerKey: "pts", globalId: "f1",
            geometryJson: nil, propertiesJson: properties.jsonString, queuedAt: "2026-12-06T10:00:00.000Z",
            schemaHash: "h", syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: "u1",
            baseObservationId: "o0", conflictCurrentJson: nil, portal: scope.portal, mayHaveReachedServer: false))
    }

    private func patchedPics(_ api: PhotoAPI) throws -> [String] {
        let sent = try XCTUnwrap(api.patches.last)
        guard case .array(let list)? = sent["pics"] else { XCTFail("the question's answer is the photos"); return [] }
        return list.compactMap { $0["key"]?.stringValue }
    }

    func testAnUpdateAddsItsPhotoAfterTheOnesTheCachedCopyHolds() async throws {
        let (db, _, _, store) = try await world()
        let photo = try await held(store)
        let cached: JSONValue = .object(["type": .string("Feature"), "id": .string("f1"), "geometry": .null,
                                         "properties": .object(["pics": .array([descriptor("s1"), descriptor("s2")])])])
        try await db.insertFeatures([FeatureRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1",
                                                   featureJson: cached.jsonString, cachedAt: "t")])
        try await queuedUpdate(db, properties: .object([:]))
        let api = PhotoAPI()
        let r = try await QueueDrain(db: db, engine: FieldEngineDrain(engine: try engine()), api: api, blobs: store).drain(collectionId: "c1", scope: scope, manual: false)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(try patchedPics(api), ["s1", "s2", "feature-attachment/abc.jpg"])
        let gone = try await db.blob(id: photo.id)
        XCTAssertNil(gone, "the file goes once the update is sent")
    }

    func testAnUpdateOfARecordNotOnThePhoneKeepsTheDescriptorsItsRowCarries() async throws {
        let (db, _, _, store) = try await world()
        _ = try await held(store)
        try await queuedUpdate(db, properties: .object(["pics": .array([descriptor("s1"), descriptor("s2")])]))
        let api = PhotoAPI()
        let r = try await QueueDrain(db: db, engine: FieldEngineDrain(engine: try engine()), api: api, blobs: store).drain(collectionId: "c1", scope: scope, manual: false)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(try patchedPics(api), ["s1", "s2", "feature-attachment/abc.jpg"])
    }

    func testARetryAfterAFailedUpdateDoesNotDoubleThePhoto() async throws {
        let (db, _, _, store) = try await world()
        let photo = try await held(store)
        try await queuedUpdate(db, properties: .object(["pics": .array([descriptor("s1")])]))
        let api = PhotoAPI()
        api.patchError = PortalError.server(status: 503, message: "busy")
        let drain = QueueDrain(db: db, engine: FieldEngineDrain(engine: try engine()), api: api, blobs: store)
        let first = try await drain.drain(collectionId: "c1", scope: scope, manual: false)
        XCTAssertEqual(first.failed, 1)
        let kept = try await db.blob(id: photo.id)
        XCTAssertNotNil(kept, "the file waits for the retry")
        api.patchError = nil
        let second = try await drain.drain(collectionId: "c1", scope: scope, manual: true)
        XCTAssertEqual(second.synced, 1)
        XCTAssertEqual(try patchedPics(api), ["s1", "feature-attachment/abc.jpg"])
    }

    func testARefusedUploadKeepsTheFileAndTheInsertForALaterTry() async throws {
        let (db, _, _, store) = try await world()
        let photo = try await held(store)
        try await queued(db)
        let api = PhotoAPI()
        api.presignError = PortalError.server(status: 503, message: "busy")
        let r = try await QueueDrain(db: db, engine: FieldEngineDrain(engine: try engine()), api: api, blobs: store).drain(collectionId: "c1", scope: scope, manual: false)
        XCTAssertEqual(r.failed, 1)
        XCTAssertTrue(api.inserts.isEmpty, "the record does not go without its photo")
        let kept = try await db.blob(id: photo.id)
        XCTAssertEqual(kept?.state, "insert-sent", "marked, so a retry after a lost answer knows it went with the insert")
        XCTAssertNotNil(store.data(photo.id))
    }

    func testAnInsertThatAlreadyLandedDeletesItsFilesWithoutUploadingAgain() async throws {
        let (db, _, _, store) = try await world()
        let photo = try await held(store, state: "insert-sent")
        try await queued(db, marked: true)
        let api = PhotoAPI()
        api.landed = true
        let r = try await QueueDrain(db: db, engine: FieldEngineDrain(engine: try engine()), api: api, blobs: store).drain(collectionId: "c1", scope: scope, manual: false)
        XCTAssertEqual(r.synced, 1)
        XCTAssertEqual(api.uploads, 0)
        let gone = try await db.blob(id: photo.id)
        XCTAssertNil(gone)
    }

    func testAFileForAnotherAccountIsNotSent() async throws {
        let (db, _, _, store) = try await world()
        var other = BlobRecord(id: "x", collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "f1", fieldKey: "pics",
                               fileName: "p.jpg", mimeType: "image/jpeg", sizeBytes: 3, capturedAt: "t", ownerUserId: "u2", portal: scope.portal, state: "pending")
        other.sizeBytes = 3
        _ = try await store.save(other, data: Data([1, 2, 3]))
        try await queued(db)
        let api = PhotoAPI()
        _ = try await QueueDrain(db: db, engine: FieldEngineDrain(engine: try engine()), api: api, blobs: store).drain(collectionId: "c1", scope: scope, manual: false)
        XCTAssertEqual(api.uploads, 0)
    }
}

@MainActor
final class BlobCleanupTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")

    /// Old enough for the launch sweep (it leaves held files younger than a week alone).
    private func blob(_ id: String, feature: String, state: String = "held", capturedAt: String = "2020-01-01T00:00:00Z") -> BlobRecord {
        BlobRecord(id: id, collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: feature, fieldKey: "pics", fileName: "p.jpg",
                   mimeType: "image/jpeg", sizeBytes: 1, capturedAt: capturedAt, ownerUserId: "u1", portal: scope.portal, state: state)
    }

    /// Record-first sending deletes the queue row while the photos are still to upload; the sweep must not take them.
    func testTheLaunchSweepKeepsPhotosWaitingToBeSentEvenWithNoRecordBehindThem() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("sweep-" + UUID().uuidString, isDirectory: true)
        let db = try FieldDatabase()
        let store = BlobStore(supportDir: dir, db: db)
        for state in ["pending", "uploading", "failed", "rejected"] {
            _ = try await store.save(blob("b-" + state, feature: "sent-record", state: state), data: Data([1]))
        }
        await store.sweep()
        for state in ["pending", "uploading", "failed", "rejected"] {
            let row = try await db.blob(id: "b-" + state)
            XCTAssertNotNil(row, state)
            XCTAssertNotNil(store.data("b-" + state), state)
        }
    }

    func testTheLaunchSweepRemovesFilesThatBelongToNothing() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("sweep-" + UUID().uuidString, isDirectory: true)
        let db = try FieldDatabase()
        let store = BlobStore(supportDir: dir, db: db)
        _ = try await store.save(blob("kept", feature: "f1"), data: Data([1]))
        _ = try await store.save(blob("orphan", feature: "gone"), data: Data([1]))
        try await db.saveDraft(DraftRecord(id: "f1", collectionId: "c1", formId: "f", layerKey: "pts", dataLayerId: "dl", responseJson: "{}",
                                           updatedAt: "t", ownerUserId: "u1", portal: scope.portal, geometryJson: nil, gpsFixJson: nil))
        try Data([9]).write(to: store.url("stray"))
        try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(-2 * 24 * 3600)], ofItemAtPath: store.url("stray").path)
        await store.sweep()
        let keptRow = try await db.blob(id: "kept")
        let orphanRow = try await db.blob(id: "orphan")
        XCTAssertNotNil(keptRow)
        XCTAssertNil(orphanRow)
        XCTAssertNotNil(store.data("kept"))
        XCTAssertNil(store.data("orphan"))
        XCTAssertNil(store.data("stray"), "a file with no row is left over from a crash")
    }

    /// Files and rows for the three sweep-safety tests: one row so the table is not empty, and a stray file of a given age.
    private func sweepSetup(strayAge: TimeInterval, strayName: String = "stray") async throws -> (BlobStore, FieldDatabase) {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("sweep-" + UUID().uuidString, isDirectory: true)
        let db = try FieldDatabase()
        let store = BlobStore(supportDir: dir, db: db)
        _ = try await store.save(blob("kept", feature: "f1"), data: Data([1]))
        try await db.saveDraft(DraftRecord(id: "f1", collectionId: "c1", formId: "f", layerKey: "pts", dataLayerId: "dl", responseJson: "{}",
                                           updatedAt: "t", ownerUserId: "u1", portal: scope.portal, geometryJson: nil, gpsFixJson: nil))
        try Data([9]).write(to: store.url(strayName))
        try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(-strayAge)], ofItemAtPath: store.url(strayName).path)
        return (store, db)
    }

    /// An error is never an empty list: when the photo rows cannot be read, no file goes, whatever its age. Only the
    /// `blob` table is made unreadable; the sweep stops at that first read, before the kept edits are looked at.
    func testTheLaunchSweepRemovesNothingWhenThePhotoRowsCannotBeRead() async throws {
        let (store, db) = try await sweepSetup(strayAge: 30 * 24 * 3600)
        try await db.queue.write { try $0.execute(sql: "ALTER TABLE blob RENAME TO blob_away") }
        await store.sweep()
        XCTAssertNotNil(store.data("stray"))
        XCTAssertNotNil(store.data("kept"))
    }

    /// The photo rows read fine (so the table is not empty) and the old stray file is unowned, but the kept edits cannot be
    /// read: the sweep must not take the file, because it cannot tell whether an edit names it.
    func testTheLaunchSweepRemovesNothingWhenTheKeptEditsCannotBeRead() async throws {
        let (store, db) = try await sweepSetup(strayAge: 30 * 24 * 3600)
        try await db.queue.write { try $0.execute(sql: "ALTER TABLE form RENAME TO form_away") }
        await store.sweep()
        XCTAssertNotNil(store.data("stray"))
        XCTAssertNotNil(store.data("kept"))
    }

    /// The launch task is cancelled at once (a sign-out right at launch). A cancelled read throws, and a file that a row
    /// names is never taken, whichever way the race goes.
    func testTheLaunchSweepKeepsEveryFileARowNamesWhenItsTaskIsCancelled() async throws {
        let (store, _) = try await sweepSetup(strayAge: 30 * 24 * 3600)
        let task = Task { await store.sweep() }
        task.cancel()
        await task.value
        XCTAssertNotNil(store.data("kept"))
    }

    /// A capture writes the file first and the row second: a file written a moment ago is not left over from a crash.
    func testTheLaunchSweepLeavesAFileThatIsLessThanADayOld() async throws {
        let (store, _) = try await sweepSetup(strayAge: 3600)
        await store.sweep()
        XCTAssertNotNil(store.data("stray"))
    }

    /// A file an unfinished edit, draft or queued record still names is not lost, even with no row.
    func testTheLaunchSweepLeavesAFileThatAKeptEditStillNames() async throws {
        let (store, db) = try await sweepSetup(strayAge: 30 * 24 * 3600)
        try await db.upsert(FormRecord(id: "editdraft/x", schemaJson: "{\"photos\":[\"stray\"]}", requiredEngineVersion: nil, cachedAt: "t"))
        await store.sweep()
        XCTAssertNotNil(store.data("stray"))
    }

    /// No rows at all but files in the folder looks the same as a reset database: nothing is removed.
    func testTheLaunchSweepRemovesNothingWhenThereAreNoRowsButThereAreFiles() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("sweep-" + UUID().uuidString, isDirectory: true)
        let db = try FieldDatabase()
        let store = BlobStore(supportDir: dir, db: db)
        try FileManager.default.createDirectory(at: dir.appendingPathComponent("blobs"), withIntermediateDirectories: true)
        try Data([9]).write(to: store.url("stray"))
        try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(-30 * 24 * 3600)], ofItemAtPath: store.url("stray").path)
        await store.sweep()
        XCTAssertNotNil(store.data("stray"))
    }

    /// The sweep still does its job: an old file with no row and no owner goes, and a file a row names stays.
    func testTheLaunchSweepStillRemovesAnOldUnownedFile() async throws {
        let (store, _) = try await sweepSetup(strayAge: 30 * 24 * 3600)
        await store.sweep()
        XCTAssertNil(store.data("stray"))
        XCTAssertNotNil(store.data("kept"))
    }

    func testDiscardingARefusedRecordTakesItsFilesWithIt() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("disc-" + UUID().uuidString, isDirectory: true)
        let db = try FieldDatabase()
        let store = BlobStore(supportDir: dir, db: db)
        _ = try await store.save(blob("b1", feature: "f1"), data: Data([1]))
        try await db.saveQueueRow(QueueRecord(
            id: "q1", collectionId: "c1", op: "insert", dataLayerId: "dl", layerKey: "pts", globalId: "f1", geometryJson: nil, propertiesJson: "{}",
            queuedAt: "t", schemaHash: "h", syncStatus: "rejected", failureJson: nil, lastAttemptAt: nil, retryCount: 1, ownerUserId: "u1",
            baseObservationId: nil, conflictCurrentJson: nil, portal: scope.portal, mayHaveReachedServer: true))
        let model = OutboxViewModel(db: db, blobs: store, scope: { self.scope }, sync: { _ in nil })
        await model.load()
        let row = try XCTUnwrap(model.rows.first)
        await model.discardTapped(row)
        await model.discardTapped(row)
        let gone = try await db.blob(id: "b1")
        XCTAssertNil(gone)
        XCTAssertNil(store.data("b1"))
    }
}
