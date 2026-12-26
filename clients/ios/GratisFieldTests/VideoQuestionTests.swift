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
        let note = VideoPending.Sidecar(questionKey: "clip", path: "rows.0.clip", entryKeys: ["rows.0": "e1"], lineage: "L", started: Date(timeIntervalSince1970: 1_700_000_000),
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

    func testAQuickTimeClipHasAMovNameAndTheMp4NameIsUnchanged() {
        XCTAssertTrue(VideoLimits.fileName(at: Date(timeIntervalSince1970: 0), suffix: "ab12", ext: "mov").hasSuffix("-ab12.mov"))
        XCTAssertTrue(VideoLimits.fileName(at: Date(timeIntervalSince1970: 0), suffix: "ab12").hasSuffix("-ab12.mp4"))
    }
}
