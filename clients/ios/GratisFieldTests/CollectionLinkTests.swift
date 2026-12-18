// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class CollectionLinkTests: XCTestCase {
    private let id = "3f2b8c1e-9d4a-4e6b-8a1c-0f5d7e2b9a34"

    func testReadsTheAppLinkTheLandingPageMakes() {
        let link = CollectionLink.parse("gratisgis://open?portal=https%3A%2F%2Fmaps.example.org&collection=\(id)")
        XCTAssertEqual(link, CollectionLink(portal: "https://maps.example.org", collectionId: id))
    }

    func testReadsTheWebLinkInTheQrCode() {
        XCTAssertEqual(CollectionLink.parse("https://Maps.Example.org/open-in-app/\(id)"),
                       CollectionLink(portal: "https://maps.example.org", collectionId: id))
        XCTAssertEqual(CollectionLink.parse("https://maps.example.org:8443/open-in-app/\(id)/"),
                       CollectionLink(portal: "https://maps.example.org:8443", collectionId: id))
    }

    func testRefusesAPlainHttpPortal() {
        XCTAssertNil(CollectionLink.parse("gratisgis://open?portal=http%3A%2F%2Fmaps.example.org&collection=\(id)"))
        XCTAssertNil(CollectionLink.parse("http://maps.example.org/open-in-app/\(id)"))
    }

    func testRefusesAnythingThatIsNotACollectionId() {
        XCTAssertNil(CollectionLink.parse("gratisgis://open?portal=https%3A%2F%2Fm.example.org&collection=..%2Fadmin"))
        XCTAssertNil(CollectionLink.parse("https://m.example.org/open-in-app/not-an-id"))
        XCTAssertNil(CollectionLink.parse("https://m.example.org/other/\(id)"))
    }

    func testRefusesTheSignInRedirectAndGarbage() {
        XCTAssertNil(CollectionLink.parse("gratisgis://auth-callback?code=1&state=2"))
        XCTAssertNil(CollectionLink.parse(nil))
        XCTAssertNil(CollectionLink.parse("   "))
    }

    func testRefusesUserInfoTricks() {
        XCTAssertNil(CollectionLink.parse("gratisgis://open?portal=https%3A%2F%2Fgood.org%40evil.org&collection=\(id)"))
    }

    func testComparesPortalsLoosely() {
        XCTAssertTrue(CollectionLink.samePortal("https://Maps.example.org/", "https://maps.example.org"))
        XCTAssertFalse(CollectionLink.samePortal("https://maps.example.org", "https://other.example.org"))
        XCTAssertFalse(CollectionLink.samePortal("", "https://maps.example.org"))
    }

    func testALinkDuringRestoreIsHeldUntilTheRestoreEnds() {
        let link = CollectionLink(portal: "https://maps.example.org", collectionId: id)
        var hold = LinkHold()
        XCTAssertNil(hold.offer(link, restoring: true))
        XCTAssertEqual(hold.release(), link)
        XCTAssertNil(hold.release())
    }

    func testALinkAfterRestoreIsActedOnAtOnce() {
        let link = CollectionLink(portal: "https://maps.example.org", collectionId: id)
        var hold = LinkHold()
        XCTAssertEqual(hold.offer(link, restoring: false), link)
        XCTAssertNil(hold.release())
    }
}
