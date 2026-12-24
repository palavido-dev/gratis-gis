// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// The rules for when the map shows an alert, in every order, with no simulator: time is stepped by hand.
@MainActor
final class MapAlertQueueTests: XCTestCase {
    private var due: [() -> Void] = []

    private func makeQueue() -> MapAlertQueue {
        due = []
        return MapAlertQueue(delay: 0.5, schedule: { [unowned self] _, block in self.due.append(block) })
    }

    /// Let the half second pass: every timer that was waiting runs, in the order it was set.
    private func settle() {
        let now = due
        due = []
        now.forEach { $0() }
    }

    private let location = MapAlert.location(.restricted)
    private let stop = MapAlert.voice(.unavailable, stop: true)

    func testAnAlertShowsAtOnceWhenTheScreenIsQuiet() {
        let q = makeQueue()
        q.add(location)
        XCTAssertEqual(q.current, location)
    }

    func testAnAlertWaitsBehindACoverAndSheetAndShowsHalfASecondAfterTheLast() {
        let q = makeQueue()
        q.setCover(true)
        q.setSheet(true)
        q.add(stop)
        XCTAssertNil(q.current)
        q.setCover(false)
        settle()
        XCTAssertNil(q.current, "a sheet is still up")
        q.setSheet(false)
        XCTAssertNil(q.current, "not before the half second")
        settle()
        XCTAssertEqual(q.current, stop)
    }

    func testBothWaitingBehindOneSheetAreBothSaid_inEitherOrder() {
        for order in [[location, stop], [stop, location]] {
            let q = makeQueue()
            q.setSheet(true)
            order.forEach { q.add($0) }
            q.setSheet(false)
            settle()
            XCTAssertEqual(q.current, order[0], "the first asked for is said first")
            q.answered()
            XCTAssertNil(q.current, "the second waits for the first to have gone")
            settle()
            XCTAssertEqual(q.current, order[1], "and is not lost")
            q.answered()
            settle()
            XCTAssertNil(q.current)
            XCTAssertTrue(q.pending.isEmpty)
        }
    }

    func testAnAlertAskedForWhileAnotherIsOnScreenWaits() {
        let q = makeQueue()
        q.add(location)
        q.add(stop)
        XCTAssertEqual(q.current, location)
        XCTAssertEqual(q.pending, [stop])
        q.answered()
        XCTAssertNil(q.current)
        settle()
        XCTAssertEqual(q.current, stop)
    }

    func testAnAlertNoLongerNeededIsDroppedJustBeforeItShows() {
        let q = makeQueue()
        var locationOn = false
        q.setSheet(true)
        q.add(location, stillNeeded: { !locationOn })
        locationOn = true
        q.setSheet(false)
        settle()
        XCTAssertNil(q.current, "location was turned on meanwhile")
        XCTAssertTrue(q.pending.isEmpty)
    }

    func testTheAlertThatIsNotNeededDoesNotHoldUpTheOneBehindIt() {
        let q = makeQueue()
        q.setSheet(true)
        q.add(location, stillNeeded: { false })
        q.add(stop)
        q.setSheet(false)
        settle()
        XCTAssertEqual(q.current, stop)
    }

    func testTheSameKindReplacesInsteadOfPilingUp() {
        let q = makeQueue()
        q.setCover(true)
        q.add(.voice(.unavailable, stop: true))
        q.add(.voice(.noLanguagePack, stop: true))
        XCTAssertEqual(q.pending, [.voice(.noLanguagePack, stop: true)], "only the newest is worth saying")
    }

    func testAScreenThatBusiesAgainBeforeTheHalfSecondKeepsTheAlertWaiting() {
        let q = makeQueue()
        q.setSheet(true)
        q.add(stop)
        q.setSheet(false)
        q.setCover(true)
        settle()
        XCTAssertNil(q.current, "a cover went up in the half second")
        q.setCover(false)
        settle()
        XCTAssertEqual(q.current, stop)
    }

    func testASheetToldBeforeTheCoverIsClearedNeverLeavesAGap() {
        // A related record's form closes and the parent's details open in the same update.
        let q = makeQueue()
        q.setCover(true)
        q.add(stop)
        q.setSheet(true)
        q.setCover(false)
        settle()
        XCTAssertNil(q.current, "the details sheet is still up")
        q.setSheet(false)
        settle()
        XCTAssertEqual(q.current, stop)
    }

    func testAnAlertIsNeverGivenUpOnForTakingLong() {
        let q = makeQueue()
        q.setCover(true)
        q.add(stop)
        for _ in 0..<500 { settle() }
        XCTAssertEqual(q.pending, [stop], "still waiting however long the form is open")
        q.setCover(false)
        settle()
        XCTAssertEqual(q.current, stop)
    }

    func testClearingEmptiesEverythingAndStopsOldTimers() {
        let q = makeQueue()
        q.setSheet(true)
        q.add(stop)
        q.setSheet(false)
        q.clear()
        settle()
        XCTAssertNil(q.current)
        XCTAssertTrue(q.pending.isEmpty)
    }

    func testTheOnShowHookRunsWhenTheAlertIsShownNotBefore() {
        let q = makeQueue()
        var shown = 0
        q.setCover(true)
        q.add(stop, onShow: { shown += 1 })
        XCTAssertEqual(shown, 0)
        q.setCover(false)
        settle()
        XCTAssertEqual(shown, 1)
    }
}

@MainActor
final class MapAlertQueuePutBackTests: XCTestCase {
    private var due: [() -> Void] = []
    private func makeQueue() -> MapAlertQueue {
        due = []
        return MapAlertQueue(delay: 0.5, schedule: { [unowned self] _, block in self.due.append(block) })
    }
    private func settle() { let now = due; due = []; now.forEach { $0() } }
    private let stop = MapAlert.voice(.unavailable, stop: true)
    private let location = MapAlert.location(.restricted)

    func testAnAlertShownAsASheetOpensIsPutBackAndSaidAfterIt() {
        let q = makeQueue()
        q.add(stop)
        XCTAssertEqual(q.current, stop)
        q.setSheet(true)
        XCTAssertNil(q.current, "SwiftUI drops it, so it is no longer counted as showing")
        XCTAssertEqual(q.pending, [stop], "and is waiting at the front")
        q.setSheet(false)
        settle()
        XCTAssertEqual(q.current, stop, "shown again once the sheet has gone")
    }

    func testThePutBackAlertGoesBeforeTheOnesThatWaited() {
        let q = makeQueue()
        q.add(stop)
        q.add(location)
        q.setCover(true)
        XCTAssertEqual(q.pending, [stop, location])
        q.setCover(false)
        settle()
        XCTAssertEqual(q.current, stop)
    }

    func testAnAnswerFromAnAlertThatIsNotOnScreenChangesNothing() {
        let q = makeQueue()
        q.add(stop)
        q.setSheet(true)
        q.answered()
        XCTAssertEqual(q.pending, [stop], "a put-back alert is not on screen: only a tap on a shown alert is an answer")
        q.setSheet(false)
        settle()
        XCTAssertEqual(q.current, stop)
    }

    func testAnAnswerBeforeTheSheetLeavesNothingToPutBack() {
        let q = makeQueue()
        q.add(stop)
        q.answered()
        q.setSheet(true)
        XCTAssertTrue(q.pending.isEmpty)
        q.setSheet(false)
        settle()
        XCTAssertNil(q.current)
    }
}
