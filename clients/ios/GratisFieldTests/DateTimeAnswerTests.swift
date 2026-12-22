// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class DateTimeAnswerTests: XCTestCase {
    private let zone = TimeZone(identifier: "America/Los_Angeles")!

    private func at(_ text: String) -> Date {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = zone
        f.dateFormat = "yyyy-MM-dd HH:mm"
        return f.date(from: text)!
    }

    func testAnEmptyAnswerHasNoDayAndNoTime() {
        for kind in [QuestionKind.date, .time, .dateTime] {
            let p = DateTimeAnswer.parts(kind: kind, stored: "", zone: zone)
            XCTAssertEqual(p.date, "")
            XCTAssertEqual(p.time, "")
        }
    }

    func testTheTwoPiecesOfADateAndTimeAreShownInLocalTime() {
        let p = DateTimeAnswer.parts(kind: .dateTime, stored: "2026-12-21T14:30:00-08:00", zone: zone)
        XCTAssertEqual(p.date, "2026-12-21")
        XCTAssertEqual(p.time, "14:30")
        XCTAssertEqual(DateTimeAnswer.parts(kind: .date, stored: "2026-12-21", zone: zone).date, "2026-12-21")
        XCTAssertEqual(DateTimeAnswer.parts(kind: .time, stored: "09:05", zone: zone).time, "09:05")
    }

    func testAnOlderAnswerWithNoOffsetOrNoTimeStillReads() {
        XCTAssertEqual(DateTimeAnswer.parts(kind: .dateTime, stored: "2026-12-21T14:30", zone: zone).time, "14:30")
        XCTAssertEqual(DateTimeAnswer.parts(kind: .dateTime, stored: "2026-12-21", zone: zone).time, "00:00")
    }

    func testPickingADayOnAnEmptyDateAndTimeStoresMidnightOfThatDay() {
        let a = DateTimeAnswer.afterDate(kind: .dateTime, picked: at("2026-12-21 10:11"), stored: "", zone: zone)
        XCTAssertEqual(a, "2026-12-21T00:00:00-08:00")
    }

    func testPickingATimeOnAnEmptyDateAndTimeUsesTodayButOnlyAfterThePick() {
        let a = DateTimeAnswer.afterTime(kind: .dateTime, picked: at("2020-01-01 16:45"), stored: "", today: at("2026-12-21 08:00"), zone: zone)
        XCTAssertEqual(a, "2026-12-21T16:45:00-08:00")
    }

    func testPickingOnePieceKeepsTheOther() {
        let stored = "2026-12-21T14:30:00-08:00"
        XCTAssertEqual(DateTimeAnswer.afterDate(kind: .dateTime, picked: at("2026-12-25 03:00"), stored: stored, zone: zone), "2026-12-25T14:30:00-08:00")
        XCTAssertEqual(DateTimeAnswer.afterTime(kind: .dateTime, picked: at("2026-01-01 07:15"), stored: stored, today: Date(), zone: zone), "2026-12-21T07:15:00-08:00")
    }

    func testADateAndATimeQuestionStoreOnlyTheirOwnPiece() {
        XCTAssertEqual(DateTimeAnswer.afterDate(kind: .date, picked: at("2026-12-21 10:11"), stored: "", zone: zone), "2026-12-21")
        XCTAssertEqual(DateTimeAnswer.afterTime(kind: .time, picked: at("2026-12-21 10:11"), stored: "", today: Date(), zone: zone), "10:11")
    }

    func testTheOffsetFollowsTheDayNotTheDeviceNow() {
        // Summer time on the day picked, whatever the offset today.
        let a = DateTimeAnswer.afterDate(kind: .dateTime, picked: at("2026-07-04 12:00"), stored: "", zone: zone)
        XCTAssertEqual(a, "2026-07-04T00:00:00-07:00")
    }
}
