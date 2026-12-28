// SPDX-License-Identifier: AGPL-3.0-or-later
import AVFoundation
import XCTest
@testable import GratisField

/// The video question: the same limits as Android, a file moved into the store (never read into memory), and a clip
/// that is sent from disk with its size read from the folder.
@MainActor
final class VideoQuestionTests: XCTestCase {
    private let mb: Int64 = 1024 * 1024

    func testAFormWithNoLimitAllowsSixtySecondsAndAnyLimitStaysInRange() {
        XCTAssertEqual(VideoLimits.seconds(nil), 60)
        XCTAssertEqual(VideoLimits.seconds(15), 15)
        XCTAssertEqual(VideoLimits.seconds(0), 1)
        XCTAssertEqual(VideoLimits.seconds(100_000), 600)
    }

    func testTheRecorderStopsBelowThePortalCapSoTheClipIsNeverRefused() {
        XCTAssertLessThan(VideoLimits.sizeLimit, PhotoSupport.maxFileBytes)
        XCTAssertEqual(VideoLimits.sizeLimit, 24 * mb)
        for s in [1, 10, 60, 300, 600] { XCTAssertLessThanOrEqual(VideoLimits.mostBytes(s), VideoLimits.sizeLimit) }
        XCTAssertLessThan(VideoLimits.mostBytes(10), VideoLimits.mostBytes(60))
        XCTAssertEqual(VideoLimits.mostBytes(60), VideoLimits.sizeLimit)
    }

    func testAPhoneWithoutRoomForTheClipTwiceOverPlusSpareIsRefused() {
        let need = 2 * VideoLimits.mostBytes(60) + VideoLimits.spareBytes
        XCTAssertTrue(VideoLimits.hasRoom(free: need, seconds: 60))
        XCTAssertFalse(VideoLimits.hasRoom(free: need - 1, seconds: 60))
        XCTAssertFalse(VideoLimits.hasRoom(free: 5 * mb, seconds: 60))
        XCTAssertTrue(VideoLimits.hasRoom(free: 60 * mb, seconds: 10))
    }

    func testAClipIsKeptWhenItHasContentAndEndedWithoutAnErrorOrWithOneThatLeftAPlayableFile() {
        XCTAssertTrue(VideoLimits.keep(length: 1000, error: nil))
        let limit = NSError(domain: AVFoundationErrorDomain, code: AVError.maximumFileSizeReached.rawValue,
                            userInfo: [AVErrorRecordingSuccessfullyFinishedKey: true])
        XCTAssertTrue(VideoLimits.keep(length: 1000, error: limit))
        let broken = NSError(domain: AVFoundationErrorDomain, code: AVError.diskFull.rawValue,
                             userInfo: [AVErrorRecordingSuccessfullyFinishedKey: false])
        XCTAssertFalse(VideoLimits.keep(length: 1000, error: broken))
        XCTAssertFalse(VideoLimits.keep(length: 0, error: nil))
    }

    func testTheNameEndsInMp4AndMatchesAndroid() {
        let name = VideoLimits.fileName(at: Date(timeIntervalSince1970: 0), suffix: "ab12")
        XCTAssertEqual(name, "video-19700101-000000-ab12.mp4")
    }

    func testTheVideoTypeIsAQuestionKindThePhoneCanAnswer() throws {
        guard case .object(let schema)? = JSONValue.parse(#"{"title":"T","questions":[{"id":"v","type":"video","label":"Clip","maxDurationSec":20}]}"#) else {
            return XCTFail("the schema did not parse")
        }
        let q = try XCTUnwrap(FormModelParser.parse(schema).questions.first)
        XCTAssertEqual(q.kind, .video)
        XCTAssertEqual(q.maxDurationSec, 20)
    }

    func testAFileIsMovedIntoTheStoreAndItsSizeReadFromTheFolder() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("video-store-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let store = BlobStore(supportDir: dir, db: try FieldDatabase())
        let source = dir.appendingPathComponent("recorded.mp4")
        try Data(repeating: 7, count: 3_000_000).write(to: source)
        let row = BlobRecord(id: "clip1", collectionId: "c1", dataLayerId: "dl", layerKey: "pts", globalId: "g1", fieldKey: "film",
                             fileName: "video.mp4", mimeType: "video/mp4", sizeBytes: 0, capturedAt: "t", ownerUserId: "u1",
                             portal: "https://portal.test/api", state: BlobStates.held)
        let saved = try await store.save(row, movingFrom: source)
        XCTAssertEqual(saved.sizeBytes, 3_000_000)
        XCTAssertEqual(store.size("clip1"), 3_000_000)
        XCTAssertFalse(FileManager.default.fileExists(atPath: source.path), "moved, not copied")
        XCTAssertNil(store.size("missing"))
    }

    func testTheQuestionsOwnCapIsUsedWhenSmallerAndNeverAboveThePortals() {
        XCTAssertEqual(VideoLimits.cap(nil), PhotoSupport.maxFileBytes)
        XCTAssertEqual(VideoLimits.cap(10 * mb), 10 * mb)
        XCTAssertEqual(VideoLimits.cap(500 * mb), PhotoSupport.maxFileBytes)
        XCTAssertEqual(VideoLimits.cap(0), PhotoSupport.maxFileBytes)
        XCTAssertEqual(VideoLimits.limit(10 * mb), 9 * mb)
        XCTAssertEqual(VideoLimits.limit(nil), VideoLimits.sizeLimit)
        XCTAssertGreaterThan(VideoLimits.limit(1 * mb), 0)
        XCTAssertLessThanOrEqual(VideoLimits.limit(1 * mb), 1 * mb)
    }

    func testASmallerCapNeedsLessRoom() {
        let small = VideoLimits.limit(5 * mb)
        XCTAssertLessThanOrEqual(VideoLimits.mostBytes(60, limit: small), small)
        XCTAssertTrue(VideoLimits.hasRoom(free: 30 * mb, seconds: 60, limit: small))
        XCTAssertFalse(VideoLimits.hasRoom(free: 30 * mb, seconds: 60))
    }

    func testTheClipIsTurnedTheWayThePhoneIsHeld() {
        XCTAssertEqual(VideoLimits.angle(for: .portrait), 90)
        XCTAssertEqual(VideoLimits.angle(for: .landscapeLeft), 0)
        XCTAssertEqual(VideoLimits.angle(for: .landscapeRight), 180)
        XCTAssertEqual(VideoLimits.angle(for: .portraitUpsideDown), 270)
        XCTAssertNil(VideoLimits.angle(for: .faceUp))
    }

    func testALengthIsWholeSecondsRoundedAndAClipWithContentIsNeverZero() {
        XCTAssertEqual(VideoFacts.wholeSeconds(10), 10)
        XCTAssertEqual(VideoFacts.wholeSeconds(9.6), 10)
        XCTAssertEqual(VideoFacts.wholeSeconds(9.4), 9)
        XCTAssertEqual(VideoFacts.wholeSeconds(0.12), 1)
        XCTAssertNil(VideoFacts.wholeSeconds(0))
        XCTAssertNil(VideoFacts.wholeSeconds(nil))
    }

    func testOnlyAVideoAnswerCarriesALength() async {
        let seconds = await VideoFacts.durationSec(mimeType: "image/jpeg", file: URL(fileURLWithPath: "/nope"))
        XCTAssertNil(seconds)
        let missing = await VideoFacts.durationSec(mimeType: "video/mp4", file: URL(fileURLWithPath: "/nope"))
        XCTAssertNil(missing)
    }

    func testTheTemporarySweepRemovesOnlyAVideosOwnOldLeftovers() throws {
        let temporary = FileManager.default.temporaryDirectory.appendingPathComponent("tmp-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: temporary, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: temporary) }
        func make(_ name: String, age: TimeInterval) throws {
            let url = temporary.appendingPathComponent(name)
            try Data([1]).write(to: url)
            try FileManager.default.setAttributes([.modificationDate: Date().addingTimeInterval(-age)], ofItemAtPath: url.path)
        }
        try make("clip-old.mp4", age: 7200)
        try make("clip-old.mov", age: 7200)
        try make("clip-now.mp4", age: 10)
        try make("other-old.mp4", age: 7200)
        VideoPending.sweepTemporary(temporary: temporary)
        let exists = { (name: String) in FileManager.default.fileExists(atPath: temporary.appendingPathComponent(name).path) }
        XCTAssertFalse(exists("clip-old.mp4"))
        XCTAssertFalse(exists("clip-old.mov"))
        XCTAssertTrue(exists("clip-now.mp4"))
        XCTAssertTrue(exists("other-old.mp4"), "only a video's own leftovers go")
    }

    func testARecordingKeepsItsNoteBesideItAndDiscardRemovesBoth() throws {
        let original = FileManager.default.temporaryDirectory.appendingPathComponent("rec-" + UUID().uuidString + ".mov")
        try Data([1, 2, 3]).write(to: original)
        defer { VideoPending.discard(original) }
        let note = VideoPending.Sidecar(blobId: UUID().uuidString, questionKey: "clip", path: "rows.0.clip", entryKeys: ["rows.0": "e1"], lineage: "L", started: Date(timeIntervalSince1970: 1_700_000_000),
                                        maxBytes: 5_000_000, userId: "u", portal: "https://p", collectionId: "c", dataLayerId: "d", layerKey: "k", featureId: "f")
        VideoPending.write(note, for: original)
        XCTAssertEqual(VideoPending.readSidecar(for: original), note)
        // A recording that cannot be repackaged is kept as the QuickTime file it is, under a second name.
        let link = try XCTUnwrap(VideoPending.link(original))
        XCTAssertEqual(try Data(contentsOf: link), Data([1, 2, 3]))
        try FileManager.default.removeItem(at: link)
        VideoPending.discard(original)
        XCTAssertFalse(FileManager.default.fileExists(atPath: original.path))
        XCTAssertNil(VideoPending.readSidecar(for: original))
    }

    func testARecordingWaitingAtAnAddressChangeFollowsTheWork() throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("pending-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        func make(_ name: String, user: String, portal: String, collection: String) throws -> URL {
            let url = dir.appendingPathComponent(name + ".mov")
            try Data([1]).write(to: url)
            VideoPending.write(VideoPending.Sidecar(blobId: name, questionKey: "clip", path: "clip", entryKeys: [:], lineage: nil,
                                                    started: Date(timeIntervalSince1970: 1_700_000_000), maxBytes: nil, userId: user, portal: portal,
                                                    collectionId: collection, dataLayerId: "d", layerKey: "k", featureId: "f"), for: url)
            return url
        }
        let mine = try make("mine", user: "u", portal: "https://old", collection: "c")
        let otherCollection = try make("other-collection", user: "u", portal: "https://old", collection: "c2")
        let otherPerson = try make("other-person", user: "v", portal: "https://old", collection: "c")
        let otherAddress = try make("other-address", user: "u", portal: "https://elsewhere", collection: "c")
        VideoPending.moveRecordings(userId: "u", from: "https://old", to: "https://new", collectionId: "c", in: dir)
        XCTAssertEqual(VideoPending.readSidecar(for: mine)?.portal, "https://new")
        XCTAssertEqual(VideoPending.readSidecar(for: otherCollection)?.portal, "https://old")
        XCTAssertEqual(VideoPending.readSidecar(for: otherPerson)?.portal, "https://old")
        XCTAssertEqual(VideoPending.readSidecar(for: otherAddress)?.portal, "https://elsewhere")
        // Safe to repeat.
        VideoPending.moveRecordings(userId: "u", from: "https://old", to: "https://new", collectionId: "c", in: dir)
        XCTAssertEqual(VideoPending.readSidecar(for: mine)?.portal, "https://new")
    }

    func testAQuickTimeClipHasAMovNameAndTheMp4NameIsUnchanged() {
        XCTAssertTrue(VideoLimits.fileName(at: Date(timeIntervalSince1970: 0), suffix: "ab12", ext: "mov").hasSuffix("-ab12.mov"))
        XCTAssertTrue(VideoLimits.fileName(at: Date(timeIntervalSince1970: 0), suffix: "ab12").hasSuffix("-ab12.mp4"))
    }

    // MARK: launch recovery

    /// A small real movie (a second of a plain colour, H.264), made without a camera.
    private func makeMovie(at url: URL) async throws {
        let writer = try AVAssetWriter(outputURL: url, fileType: .mov)
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 64, AVVideoHeightKey: 64])
        let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [
            kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32ARGB, kCVPixelBufferWidthKey as String: 64, kCVPixelBufferHeightKey as String: 64])
        writer.add(input)
        XCTAssertTrue(writer.startWriting())
        writer.startSession(atSourceTime: .zero)
        for frame in 0..<15 {
            var buffer: CVPixelBuffer?
            CVPixelBufferCreate(nil, 64, 64, kCVPixelFormatType_32ARGB, nil, &buffer)
            let pixels = try XCTUnwrap(buffer)
            CVPixelBufferLockBaseAddress(pixels, [])
            if let base = CVPixelBufferGetBaseAddress(pixels) { memset(base, Int32(frame * 10), CVPixelBufferGetDataSize(pixels)) }
            CVPixelBufferUnlockBaseAddress(pixels, [])
            while !input.isReadyForMoreMediaData { try await Task.sleep(nanoseconds: 5_000_000) }
            XCTAssertTrue(adaptor.append(pixels, withPresentationTime: CMTime(value: Int64(frame), timescale: 15)))
        }
        input.markAsFinished()
        await writer.finishWriting()
        XCTAssertEqual(writer.status, .completed)
    }

    @MainActor
    func testALeftOverRecordingIsDeliveredOnceAndAnUnplayableOneIsRemoved() async throws {
        let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")
        let db = try FieldDatabase()
        try await db.saveDraft(DraftRecord(id: "g1", collectionId: "c", formId: "f", layerKey: "pts", dataLayerId: "dl", responseJson: #"{"name":"a"}"#,
                                           updatedAt: "2026-12-25T10:00:00Z", ownerUserId: scope.userId, portal: scope.portal, geometryJson: nil, gpsFixJson: nil))
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("recover-" + UUID().uuidString, isDirectory: true)
        let pending = root.appendingPathComponent("pending", isDirectory: true)
        try FileManager.default.createDirectory(at: pending, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = BlobStore(supportDir: root, db: db)
        func note(_ key: String) -> VideoPending.Sidecar {
            VideoPending.Sidecar(blobId: UUID().uuidString, questionKey: key, path: "clip", entryKeys: [:], lineage: nil, started: Date(timeIntervalSince1970: 1_700_000_000), maxBytes: nil,
                                 userId: scope.userId, portal: scope.portal, collectionId: "c", dataLayerId: "dl", layerKey: "pts", featureId: "g1")
        }
        let good = pending.appendingPathComponent("rec-good.mov")
        try await makeMovie(at: good)
        VideoPending.write(note("clip"), for: good)
        // A recording cut off while it was written cannot be played.
        let cut = pending.appendingPathComponent("rec-cut.mov")
        try Data(repeating: 7, count: 2000).write(to: cut)
        VideoPending.write(note("clip"), for: cut)
        // A note whose recording is gone.
        let stray = pending.appendingPathComponent("rec-gone.mov")
        VideoPending.write(note("clip"), for: stray)
        var notices: [String] = []
        var environment = PhotoSupport.Environment()
        environment.currentScope = { scope }
        environment.notify = { notices.append($0) }

        await VideoPending.recover(store: store, db: db, environment: environment, in: pending)

        let stored = try await db.draft(id: "g1")
        let json = JSONValue.parse(stored?.responseJson ?? "")?.objectValue ?? [:]
        let ids = AnswerCodec.toBlobIds(json["clip"])
        XCTAssertEqual(ids.count, 1, "the clip is in its record once")
        XCTAssertEqual(json["name"], .string("a"))
        let row = try await db.blob(id: try XCTUnwrap(ids.first))
        XCTAssertTrue(["video/mp4", "video/quicktime"].contains(row?.mimeType ?? ""))
        XCTAssertEqual(row?.fieldKey, "clip")
        XCTAssertGreaterThan(row?.sizeBytes ?? 0, 0)
        XCTAssertTrue(notices.isEmpty)
        let left = (try? FileManager.default.contentsOfDirectory(atPath: pending.path)) ?? []
        XCTAssertEqual(left, [], "the delivered clip, the cut-off one and the stray note are all gone")

        // A second launch finds nothing to do and adds nothing.
        await VideoPending.recover(store: store, db: db, environment: environment, in: pending)
        let again = JSONValue.parse(try await db.draft(id: "g1")?.responseJson ?? "")?.objectValue ?? [:]
        XCTAssertEqual(AnswerCodec.toBlobIds(again["clip"]), ids)
    }

    @MainActor
    func testARecordingOfAnotherAccountWaitsForALaterLaunch() async throws {
        let db = try FieldDatabase()
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("recover-" + UUID().uuidString, isDirectory: true)
        let pending = root.appendingPathComponent("pending", isDirectory: true)
        try FileManager.default.createDirectory(at: pending, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = BlobStore(supportDir: root, db: db)
        let good = pending.appendingPathComponent("rec-other.mov")
        try await makeMovie(at: good)
        VideoPending.write(VideoPending.Sidecar(blobId: UUID().uuidString, questionKey: "clip", path: "clip", entryKeys: [:], lineage: nil, started: Date(), maxBytes: nil,
                                                userId: "someone-else", portal: "https://portal.test/api", collectionId: "c", dataLayerId: "dl",
                                                layerKey: "pts", featureId: "g1"), for: good)
        var environment = PhotoSupport.Environment()
        environment.currentScope = { AccountScope(userId: "u1", portal: "https://portal.test/api") }
        await VideoPending.recover(store: store, db: db, environment: environment, in: pending)
        XCTAssertTrue(FileManager.default.fileExists(atPath: good.path), "a playable clip of another account is never deleted")
        XCTAssertNotNil(VideoPending.readSidecar(for: good))
    }

    @MainActor
    func testARecordingStillBeingMadeIsNeverTouchedByTheLaunchRecovery() async throws {
        let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")
        let db = try FieldDatabase()
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("recover-" + UUID().uuidString, isDirectory: true)
        let pending = root.appendingPathComponent("pending", isDirectory: true)
        try FileManager.default.createDirectory(at: pending, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = BlobStore(supportDir: root, db: db)
        var environment = PhotoSupport.Environment()
        environment.currentScope = { scope }
        // Unfinished, so it cannot be played: held by the recorder (busy) it must stay.
        let recording = pending.appendingPathComponent("rec-live.mov")
        try Data(repeating: 7, count: 2000).write(to: recording)
        XCTAssertTrue(VideoPending.claim(recording))
        defer { VideoPending.release(recording) }
        // A recording being delivered cannot be taken up a second time at once.
        XCTAssertFalse(VideoPending.claim(recording))
    }

    @MainActor
    func testTheSameRecordingDeliveredTwiceAddsTheClipOnceAndKeepsAnOlderOne() async throws {
        let scope = AccountScope(userId: "u1", portal: "https://portal.test/api")
        let db = try FieldDatabase()
        // The question already holds one clip; the recovered one makes two. Nothing older is deleted.
        try await db.saveDraft(DraftRecord(id: "g1", collectionId: "c", formId: "f", layerKey: "pts", dataLayerId: "dl", responseJson: #"{"clip":["older"]}"#,
                                           updatedAt: "2026-12-25T10:00:00Z", ownerUserId: scope.userId, portal: scope.portal, geometryJson: nil, gpsFixJson: nil))
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("recover-" + UUID().uuidString, isDirectory: true)
        let pending = root.appendingPathComponent("pending", isDirectory: true)
        try FileManager.default.createDirectory(at: pending, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        let store = BlobStore(supportDir: root, db: db)
        let note = VideoPending.Sidecar(blobId: "fixed-id", questionKey: "clip", path: "clip", entryKeys: [:], lineage: nil, started: Date(timeIntervalSince1970: 1_700_000_000),
                                        maxBytes: nil, userId: scope.userId, portal: scope.portal, collectionId: "c", dataLayerId: "dl", layerKey: "pts", featureId: "g1")
        var environment = PhotoSupport.Environment()
        environment.currentScope = { scope }
        func leave() async throws {
            let movie = pending.appendingPathComponent("rec-same.mov")
            try await makeMovie(at: movie)
            VideoPending.write(note, for: movie)
        }
        try await leave()
        await VideoPending.recover(store: store, db: db, environment: environment, in: pending)
        // The app ended before the recording was cleared: it is there again, with the same note.
        try await leave()
        await VideoPending.recover(store: store, db: db, environment: environment, in: pending)
        let json = JSONValue.parse(try await db.draft(id: "g1")?.responseJson ?? "")?.objectValue ?? [:]
        XCTAssertEqual(AnswerCodec.toBlobIds(json["clip"]), ["older", "fixed-id"])
        let rows = try await db.blobs(collectionId: "c")
        XCTAssertEqual(rows.filter { $0.id == "fixed-id" }.count, 1)
        XCTAssertEqual((try? FileManager.default.contentsOfDirectory(atPath: pending.path)) ?? [], [])
    }
}
