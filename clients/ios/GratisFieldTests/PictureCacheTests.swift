// SPDX-License-Identifier: AGPL-3.0-or-later
import UIKit
import XCTest
@testable import GratisField

final class PictureCacheTests: XCTestCase {
    /// Fetches run in parallel, so every field is read and written under one lock.
    private final class Box: @unchecked Sendable {
        private let lock = NSLock()
        private var _who: String? = "u1|portal"
        private var _clock = 1_000.0
        private var _plainCalls: [String] = []
        private var _signedCalls: [String] = []
        private var _plainAnswer: Data? = Data([1, 2, 3])
        var who: String? { get { lock.withLock { _who } } set { lock.withLock { _who = newValue } } }
        var clock: Double { get { lock.withLock { _clock } } set { lock.withLock { _clock = newValue } } }
        var plainCalls: [String] { get { lock.withLock { _plainCalls } } set { lock.withLock { _plainCalls = newValue } } }
        var signedCalls: [String] { get { lock.withLock { _signedCalls } } set { lock.withLock { _signedCalls = newValue } } }
        var plainAnswer: Data? { get { lock.withLock { _plainAnswer } } set { lock.withLock { _plainAnswer = newValue } } }
        func addPlain(_ url: String) { lock.withLock { _plainCalls.append(url) } }
        func addSigned(_ url: String) { lock.withLock { _signedCalls.append(url) } }
        func tick() -> Date { lock.withLock { _clock += 1; return Date(timeIntervalSince1970: _clock) } }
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
                            signedIn: { url, _ in box.addSigned(url); return Data([7, 7]) },
                            plain: { url, _ in box.addPlain(url); return box.plainAnswer },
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

    // MARK: a downloaded collection's pictures

    private let a = "https://images.example/a.png"
    private let b = "https://images.example/b.png"
    private let c2 = "https://images.example/c.png"

    private func kept(_ c: PictureCache, _ name: String) -> URL {
        c.accountDir("u1|portal").appendingPathComponent("kept").appendingPathComponent(PictureCache.hash(name))
    }
    private func lazy(_ c: PictureCache, _ name: String) -> URL {
        c.accountDir("u1|portal").appendingPathComponent("lazy").appendingPathComponent(PictureCache.hash(name))
    }
    private func indexFile(_ c: PictureCache) -> URL { c.accountDir("u1|portal").appendingPathComponent("kept-index.json") }
    private func exists(_ u: URL) -> Bool { FileManager.default.fileExists(atPath: u.path) }

    func testAPictureTwoCollectionsShareStaysUntilTheLastOneGoes() async {
        let c = cache()
        await c.keep(collectionId: "col1", addresses: [a, b])
        await c.keep(collectionId: "col2", addresses: [b, c2])
        XCTAssertTrue(exists(kept(c, a)) && exists(kept(c, b)) && exists(kept(c, c2)))
        await c.forget(collectionId: "col1", accountKey: "u1|portal")
        XCTAssertFalse(exists(kept(c, a)), "only col1 wanted it")
        XCTAssertTrue(exists(kept(c, b)), "col2 still lists it")
        XCTAssertTrue(exists(kept(c, c2)))
        await c.forget(collectionId: "col2", accountKey: "u1|portal")
        XCTAssertFalse(exists(kept(c, b)) || exists(kept(c, c2)))
    }

    func testTwoDownloadsAtOnceBothKeepTheirEntries() async throws {
        let c = cache()
        async let one: Void = c.keep(collectionId: "col1", addresses: [a])
        async let two: Void = c.keep(collectionId: "col2", addresses: [b])
        _ = await (one, two)
        let text = try String(contentsOf: indexFile(c))
        XCTAssertTrue(text.contains("col1") && text.contains("col2"), text)
        XCTAssertTrue(exists(kept(c, a)) && exists(kept(c, b)))
    }

    func testTheEntryIsWrittenBeforeItsPicturesArrive() async {
        final class Seen: @unchecked Sendable { var listed = false; var index: URL? }
        let seen = Seen()
        let box = self.box
        let c = PictureCache(root: root, account: { box.who }, apiBaseUrl: { "https://portal.example/api" },
                             signedIn: { _, _ in nil },
                             plain: { _, _ in
                                if let u = seen.index, let text = try? String(contentsOf: u) { seen.listed = text.contains("col1") }
                                return Data([1])
                             }, now: { box.tick() })
        seen.index = indexFile(c)
        await c.keep(collectionId: "col1", addresses: [a])
        XCTAssertTrue(seen.listed)
    }

    func testAnIndexThatCannotBeReadNeverDeletesAnythingAndTheKeptFilesBecomeLazyOnes() async throws {
        let c = cache()
        await c.keep(collectionId: "col1", addresses: [a])
        try "not json {".write(to: indexFile(c), atomically: true, encoding: .utf8)
        await c.forget(collectionId: "col1", accountKey: "u1|portal")
        XCTAssertTrue(exists(lazy(c, a)), "the file is still there, now as a lazy one")
        XCTAssertFalse(exists(kept(c, a)))
        box.plainCalls = []
        let held = await c.bytes(for: a)
        XCTAssertEqual(held, Data([1, 2, 3]))
        XCTAssertTrue(box.plainCalls.isEmpty, "served from the phone")
        // A missing index with kept files is the same case.
        await c.keep(collectionId: "col2", addresses: [b])
        try FileManager.default.removeItem(at: indexFile(c))
        await c.keep(collectionId: "col3", addresses: [c2])
        XCTAssertTrue(exists(lazy(c, b)), "col2's picture was kept, not deleted")
    }

    func testAFormThatChangedReplacesItsEntryAndThePicturesNoOneListsGo() async {
        let c = cache()
        await c.keep(collectionId: "col1", addresses: [a, b])
        await c.keep(collectionId: "col1", addresses: [a, c2])
        XCTAssertTrue(exists(kept(c, a)) && exists(kept(c, c2)))
        XCTAssertFalse(exists(kept(c, b)), "b is no longer on the form")
    }

    func testACollectionRemovedWhileItsPicturesAreOnTheirWayGetsNothingWrittenBack() async {
        final class Holder: @unchecked Sendable { var cache: PictureCache? }
        let holder = Holder()
        let box = self.box
        let c = PictureCache(root: root, account: { box.who }, apiBaseUrl: { "https://portal.example/api" },
                             signedIn: { _, _ in nil },
                             plain: { _, _ in await holder.cache?.forget(collectionId: "col1", accountKey: "u1|portal"); return Data([1, 2]) },
                             now: { box.tick() })
        holder.cache = c
        await c.keep(collectionId: "col1", addresses: [a, b])
        XCTAssertFalse(exists(kept(c, a)) || exists(kept(c, b)))
    }

    func testAKeptPictureThatDidNotArriveIsKeptWhenAFormFirstShowsIt() async {
        let c = cache()
        box.plainAnswer = nil
        await c.keep(collectionId: "col1", addresses: [a])
        XCTAssertFalse(exists(kept(c, a)))
        box.plainAnswer = Data([4, 5])
        let shown = await c.bytes(for: a)
        XCTAssertEqual(shown, Data([4, 5]))
        XCTAssertTrue(exists(kept(c, a)), "it belongs to a collection, so it is kept")
        XCTAssertFalse(exists(lazy(c, a)))
    }

    func testALazyCopyOfAPictureACollectionNeedsBecomesAKeptOne() async {
        let c = cache()
        _ = await c.bytes(for: a)
        XCTAssertTrue(exists(lazy(c, a)))
        box.plainCalls = []
        await c.keep(collectionId: "col1", addresses: [a])
        XCTAssertTrue(exists(kept(c, a)) && !exists(lazy(c, a)))
        XCTAssertTrue(box.plainCalls.isEmpty, "no second fetch")
    }

    func testKeptPicturesAreNeverDroppedForLazyOnesAndStopAtTheirBudget() async throws {
        let c = cache(total: 20, one: 100)
        box.plainAnswer = Data(repeating: 1, count: 6)
        await c.keep(collectionId: "col1", addresses: [a, b, c2, "https://images.example/d.png"])
        let dir = c.accountDir("u1|portal").appendingPathComponent("kept")
        // keptCap is 80% of 20 = 16: two pictures of 6 fit, a third would not.
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: dir.path).count, 2)
        _ = await c.bytes(for: "https://images.example/z.png")
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: dir.path).count, 2, "the lazy picture does not push a kept one out")
    }

    func testTheFormsPicturesAreListedFromTheirQuestions() {
        let schema = JSONValue.parse("""
        [{"type":"image-display","imageUrl":"https://x/1.png"},
         {"type":"group","children":[{"type":"image-choice","choices":[{"value":"a","imageUrl":"https://x/2.png"},{"value":"b","imageUrl":""},{"value":"c"}]}]},
         {"type":"text","imageUrl":"https://x/ignored.png"},
         {"type":"image-hotspot","imageUrl":"https://x/3.png","maxPoints":2},
         {"type":"sketch","backgroundImageUrl":"https://x/4.png"}]
        """)
        XCTAssertEqual(PictureRefs.fromQuestions(schema), ["https://x/1.png", "https://x/2.png", "https://x/3.png", "https://x/4.png"])
    }

    func testARemovalForAnotherAccountEditsThatAccountsIndexNotTheSignedInOne() async {
        let c = cache()
        await c.keep(collectionId: "col1", addresses: [a])
        box.who = "u2|portal"
        await c.keep(collectionId: "col1", addresses: [b])
        await c.forget(collectionId: "col1", accountKey: "u1|portal")
        XCTAssertFalse(exists(kept(c, a)), "u1's picture went")
        let other = c.accountDir("u2|portal").appendingPathComponent("kept").appendingPathComponent(PictureCache.hash(b))
        XCTAssertTrue(exists(other), "u2's entry is untouched")
    }

    func testForgetWithNoIndexFileAndNoKeptFilesChangesNothing() async {
        let c = cache()
        await c.forget(collectionId: "col1", accountKey: "u1|portal")
        XCTAssertFalse(exists(indexFile(c)))
    }

    func testAFetcherThatNeverAnswersEndsWithTheBudgetAndKeepsNothing() async throws {
        let box = self.box
        let c = PictureCache(root: root, account: { box.who }, apiBaseUrl: { "https://portal.example/api" },
                             signedIn: { _, _ in nil },
                             plain: { _, _ in try? await Task.sleep(nanoseconds: 60_000_000_000); return Data([1]) },
                             keepBudget: 0.2, now: { box.tick() })
        await c.keep(collectionId: "col1", addresses: [a, b])
        XCTAssertFalse(exists(kept(c, a)) || exists(kept(c, b)))
        XCTAssertTrue(try String(contentsOf: indexFile(c)).contains("col1"), "the entry stays, so a later show can keep them")
    }
}
