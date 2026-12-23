// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class BackgroundSendTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_000_000)

    func testManualAsksForNothing() {
        XCTAssertNil(BackgroundSend.earliestStart(minutes: SendPolicy.manual, now: now))
    }

    func testRightAwayWaitsTheMinimum() {
        XCTAssertEqual(BackgroundSend.earliestStart(minutes: SendPolicy.immediate, now: now), now.addingTimeInterval(60))
    }

    func testTimedModeIsTheEarliestStart() {
        XCTAssertEqual(BackgroundSend.earliestStart(minutes: 15, now: now), now.addingTimeInterval(15 * 60))
    }

    func testUnknownValueActsAsRightAway() {
        XCTAssertEqual(BackgroundSend.earliestStart(minutes: 7, now: now), now.addingTimeInterval(60))
    }
}
