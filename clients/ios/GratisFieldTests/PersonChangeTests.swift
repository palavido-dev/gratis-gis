// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class PersonChangeTests: XCTestCase {
    func testAnotherPersonIsAChange() { XCTAssertTrue(PersonChange.differs("a", "b")) }
    func testTheSamePersonKeepsEverything() { XCTAssertFalse(PersonChange.differs("a", "a")) }
    func testNothingOpenIsNotAChange() { XCTAssertFalse(PersonChange.differs(nil, "b")) }
    func testThePreviousPersonIsTheScreensOwnerElseTheStoredOneElseTheSignedInOne() {
        XCTAssertEqual(PersonChange.previous(screens: "s", stored: "a", signedIn: "b"), "s")
        XCTAssertEqual(PersonChange.previous(screens: nil, stored: "a", signedIn: "b"), "a")
        XCTAssertEqual(PersonChange.previous(screens: nil, stored: nil, signedIn: "b"), "b")
        XCTAssertNil(PersonChange.previous(screens: nil, stored: nil, signedIn: nil))
    }
}
