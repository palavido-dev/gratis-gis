// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class PictureFetcherTests: XCTestCase {
    func testReadsAPictureAndSendsNoCredentialsOfAnyKind() async {
        var seen: URLRequest?
        let session = StubURLProtocol.makeSession { req in seen = req; return .init(status: 200, body: Data([9, 8, 7])) }
        let got = await PictureFetcher(session: session).fetch("https://images.example/a.png", maxBytes: 100)
        XCTAssertEqual(got, Data([9, 8, 7]))
        XCTAssertNil(seen?.value(forHTTPHeaderField: "Authorization"))
        XCTAssertNil(seen?.value(forHTTPHeaderField: "Cookie"))
        XCTAssertEqual(seen?.httpShouldHandleCookies, false)
    }

    func testGivesUpOnAnErrorAnOversizeBodyAnEmptyOneAndAnHttpAddress() async {
        let down = StubURLProtocol.makeSession { _ in .init(status: 500) }
        let a = await PictureFetcher(session: down).fetch("https://images.example/a.png", maxBytes: 100)
        XCTAssertNil(a)
        let big = StubURLProtocol.makeSession { _ in .init(status: 200, body: Data(count: 500)) }
        let b = await PictureFetcher(session: big).fetch("https://images.example/a.png", maxBytes: 100)
        XCTAssertNil(b)
        let empty = StubURLProtocol.makeSession { _ in .init(status: 200) }
        let c = await PictureFetcher(session: empty).fetch("https://images.example/a.png", maxBytes: 100)
        XCTAssertNil(c)
        let ok = StubURLProtocol.makeSession { _ in .init(status: 200, body: Data([1])) }
        let d = await PictureFetcher(session: ok).fetch("http://images.example/a.png", maxBytes: 100)
        XCTAssertNil(d)
    }

    func testARedirectIsFollowedOnlyToHttpsAndOnlyThreeTimes() {
        XCTAssertTrue(PictureFetcher.follows(to: URL(string: "https://cdn.example/b.png"), redirectsSoFar: 0))
        XCTAssertTrue(PictureFetcher.follows(to: URL(string: "https://cdn.example/b.png"), redirectsSoFar: 2))
        XCTAssertFalse(PictureFetcher.follows(to: URL(string: "https://cdn.example/b.png"), redirectsSoFar: 3))
        XCTAssertFalse(PictureFetcher.follows(to: URL(string: "http://cdn.example/b.png"), redirectsSoFar: 0))
        XCTAssertFalse(PictureFetcher.follows(to: URL(string: "file:///etc/passwd"), redirectsSoFar: 0))
        XCTAssertFalse(PictureFetcher.follows(to: nil, redirectsSoFar: 0))
    }
}
