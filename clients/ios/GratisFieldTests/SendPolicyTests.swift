// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class SendPolicyTests: XCTestCase {
    private let t0 = Date(timeIntervalSince1970: 1_000_000)

    func testRightAwaySendsAtOnce() {
        XCTAssertEqual(SendPolicy.decide(minutes: 0, lastPassEnd: t0, now: t0), .now)
    }

    func testManualNeverSendsInTheBackground() {
        XCTAssertEqual(SendPolicy.decide(minutes: -1, lastPassEnd: nil, now: t0), .never)
        XCTAssertEqual(SendPolicy.decide(minutes: -1, lastPassEnd: t0, now: t0.addingTimeInterval(86_400)), .never)
    }

    func testAnIntervalWaitsUntilItIsDue() {
        XCTAssertEqual(SendPolicy.decide(minutes: 15, lastPassEnd: t0, now: t0.addingTimeInterval(60)), .wait(14 * 60))
        XCTAssertEqual(SendPolicy.decide(minutes: 15, lastPassEnd: t0, now: t0.addingTimeInterval(15 * 60)), .now)
        XCTAssertEqual(SendPolicy.decide(minutes: 15, lastPassEnd: nil, now: t0), .now, "no pass yet: nothing to wait for")
    }

    func testAnUnknownValueSendsRightAway() {
        XCTAssertEqual(SendPolicy.clean(7), SendPolicy.immediate)
        XCTAssertEqual(SendPolicy.decide(minutes: 7, lastPassEnd: t0, now: t0), .now)
        for c in SendPolicy.choices { XCTAssertEqual(SendPolicy.clean(c), c) }
    }

    func testTheChoiceIsStoredAndComesBack() {
        let name = "test.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        let s = AppSettings(defaults: d)
        XCTAssertEqual(s.sendMinutes, SendPolicy.immediate)
        s.sendMinutes = 30
        XCTAssertEqual(AppSettings(defaults: d).sendMinutes, 30)
        d.set(99, forKey: "app.settings.sendMinutes")
        XCTAssertEqual(AppSettings(defaults: d).sendMinutes, SendPolicy.immediate)
    }

    func testASaveHoldsASendUntilItsUndoWindowEnds() {
        let hold = t0.addingTimeInterval(10)
        XCTAssertEqual(SendPolicy.decide(minutes: 0, lastPassEnd: nil, now: t0.addingTimeInterval(3), holdUntil: hold), .wait(7))
        XCTAssertEqual(SendPolicy.decide(minutes: 0, lastPassEnd: nil, now: hold, holdUntil: hold), .now)
        XCTAssertEqual(SendPolicy.decide(minutes: 15, lastPassEnd: t0, now: t0.addingTimeInterval(60), holdUntil: hold), .wait(14 * 60),
                       "an interval already longer than the window is unchanged")
        XCTAssertEqual(SendPolicy.decide(minutes: -1, lastPassEnd: nil, now: t0, holdUntil: hold), .never)
    }
}
