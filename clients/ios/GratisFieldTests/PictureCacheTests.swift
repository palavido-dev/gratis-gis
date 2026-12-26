// SPDX-License-Identifier: AGPL-3.0-or-later
import UIKit
import XCTest
@testable import GratisField

final class PictureCacheTests: XCTestCase {
    private final class Box: @unchecked Sendable {
        var who: String? = "u1|portal"
        var clock = 1_000.0
        var plainCalls: [String] = []
        var signedCalls: [String] = []
        var plainAnswer: Data? = Data([1, 2, 3])
        func tick() -> Date { clock += 1; return Date(timeIntervalSince1970: clock) }
    }

    private var root: URL!
    private let box = Box()

    override func setUp() {
        root = FileManager.default.temporaryDirectory.appendingPathComponent("pics-\(UUID().uuidString)")
    }

    override func tearDown() { try? FileManager.default.removeItem(at: root) }

    private func cache(total: Int = 1000, one: Int = 100) -> PictureCache {
        let box = self.box
        return PictureCache(root: root, account: { box.who }, apiBaseUrl: { "https://portal.example/api" },
                            signedIn: { url, _ in box.signedCalls.append(url); return Data([7, 7]) },
                            plain: { url, _ in box.plainCalls.append(url); return box.plainAnswer },
                            maxBytes: one, totalCap: total, now: { box.tick() })
    }

    func testAPictureIsFetchedOnceAndThenReadFromThePhone() async {
        let c = cache()
        let first = await c.bytes(for: "https://images.example/a.png")
        XCTAssertEqual(first, Data([1, 2, 3]))
        box.plainAnswer = nil
        let second = await c.bytes(for: "https://images.example/a.png")
        XCTAssertEqual(second, Data([1, 2, 3]))
        XCTAssertEqual(box.plainCalls.count, 1)
    }

    func testAFailureIsNotKeptSoTheNextShowAsksAgain() async {
        let c = cache()
        box.plainAnswer = nil
        let none = await c.bytes(for: "https://images.example/a.png")
        XCTAssertNil(none)
        box.plainAnswer = Data([5])
        let got = await c.bytes(for: "https://images.example/a.png")
        XCTAssertEqual(got, Data([5]))
        XCTAssertEqual(box.plainCalls.count, 2)
    }

    func testThePortalsOwnAddressUsesTheSignedInClientAndNothingElseDoes() async {
        let c = cache()
        _ = await c.bytes(for: "https://portal.example/api/files/a.png")
        _ = await c.bytes(for: "https://images.example/a.png")
        _ = await c.bytes(for: "/uploads/b.png")
        XCTAssertEqual(box.signedCalls, ["https://portal.example/api/files/a.png"])
        XCTAssertEqual(box.plainCalls, ["https://images.example/a.png", "https://portal.example/uploads/b.png"])
    }

    func testAnotherAccountNeverReadsAPicturePutAwayForThisOne() async {
        let c = cache()
        _ = await c.bytes(for: "https://images.example/a.png")
        box.who = "u2|portal"
        box.plainAnswer = Data([9])
        let other = await c.bytes(for: "https://images.example/a.png")
        XCTAssertEqual(other, Data([9]))
        XCTAssertEqual(box.plainCalls.count, 2)
        XCTAssertNotEqual(c.accountDir("u1|portal"), c.accountDir("u2|portal"))
        XCTAssertTrue(FileManager.default.fileExists(atPath: c.accountDir("u1|portal").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: c.accountDir("u2|portal").path))
    }

    func testSignedOutThereAreNoPicturesAndNothingIsAsked() async {
        box.who = nil
        let none = await cache().bytes(for: "https://images.example/a.png")
        XCTAssertNil(none)
        XCTAssertTrue(box.plainCalls.isEmpty)
    }

    func testAPictureOverTheSizeCapOrAnEmptyOneIsNotKept() async {
        let big = await cache(one: 2).bytes(for: "https://images.example/a.png")
        XCTAssertNil(big)
        box.plainAnswer = Data()
        let empty = await cache().bytes(for: "https://images.example/b.png")
        XCTAssertNil(empty)
    }

    func testPastTheTotalCapThePictureUsedLongestAgoGoesFirst() async {
        let c = cache(total: 10, one: 100)
        box.plainAnswer = Data(repeating: 1, count: 4)
        _ = await c.bytes(for: "https://images.example/a.png")
        _ = await c.bytes(for: "https://images.example/b.png")
        _ = await c.bytes(for: "https://images.example/a.png")   // a is used again, so b is now the oldest
        _ = await c.bytes(for: "https://images.example/c.png")
        let files = try? FileManager.default.contentsOfDirectory(atPath: c.accountDir("u1|portal").appendingPathComponent("lazy").path)
        XCTAssertEqual(files?.count, 2)
        box.plainCalls = []
        _ = await c.bytes(for: "https://images.example/a.png")
        XCTAssertTrue(box.plainCalls.isEmpty)
        _ = await c.bytes(for: "https://images.example/b.png")
        XCTAssertEqual(box.plainCalls, ["https://images.example/b.png"])
    }

    func testADataPictureNeedsNoFetchAndNoFile() async {
        let c = cache()
        let got = await c.bytes(for: "data:image/png;base64," + Data([4, 4]).base64EncodedString())
        XCTAssertEqual(got, Data([4, 4]))
        XCTAssertTrue(box.plainCalls.isEmpty && box.signedCalls.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.path))
    }

    func testClearingRemovesEveryAccountsPictures() async {
        let c = cache()
        _ = await c.bytes(for: "https://images.example/a.png")
        c.clearAll()
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.path))
    }

    func testAPictureStillOnItsWayWhenTheDeviceIsClearedIsNotPutAwayAfterwards() async {
        final class Holder: @unchecked Sendable { var cache: PictureCache? }
        let holder = Holder()
        let box = self.box
        let c = PictureCache(root: root, account: { box.who }, apiBaseUrl: { "https://portal.example/api" },
                             signedIn: { _, _ in nil },
                             plain: { _, _ in holder.cache?.clearAll(); return Data([1, 2, 3]) },
                             now: { box.tick() })
        holder.cache = c
        let got = await c.bytes(for: "https://images.example/a.png")
        XCTAssertEqual(got, Data([1, 2, 3]))
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.path), "nothing is kept after the clear")
    }

    func testAPictureStillOnItsWayWhenTheAccountChangesIsNotPutAwayUnderTheOldOne() async {
        let box = self.box
        let c = PictureCache(root: root, account: { box.who }, apiBaseUrl: { "https://portal.example/api" },
                             signedIn: { _, _ in nil }, plain: { _, _ in box.who = "u2|portal"; return Data([1]) },
                             now: { box.tick() })
        let got = await c.bytes(for: "https://images.example/a.png")
        XCTAssertEqual(got, Data([1]))
        XCTAssertFalse(FileManager.default.fileExists(atPath: root.path))
    }

    func testAPictureIsDecodedNoLargerThanAskedAndAHugeOneIsRefused() throws {
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 2000, height: 1000), format: { let f = UIGraphicsImageRendererFormat(); f.scale = 1; return f }())
        let png = renderer.pngData { ctx in UIColor.red.setFill(); ctx.fill(CGRect(x: 0, y: 0, width: 2000, height: 1000)) }
        let small = try XCTUnwrap(FormPictures.decode(png, maxEdge: 600))
        XCTAssertLessThanOrEqual(max(small.size.width, small.size.height) * small.scale, 600)
        XCTAssertNil(FormPictures.decode(Data([1, 2, 3]), maxEdge: 600), "bytes that are not a picture show the placeholder")
    }
}
