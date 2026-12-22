// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest

/// The Location and instruments screen, reached from the map's More menu: the phone's GPS card, the track log switch,
/// and a finished track offered as GPX. The simulator's location is a fixed point (set by the workflow), so the
/// recording gets its first point and no more; the walking rules are covered by unit tests.
final class InstrumentsFlowTests: FieldUITestCase {
    func testTheLocationScreenRecordsATrackAndOffersItAsGpx() {
        launchAndSignIn()
        openMap()
        let more = app.buttons["More"]
        XCTAssertTrue(waitFor(more, 20, "the map has no More button"))
        more.tap()
        let row = element("more.location")
        XCTAssertTrue(waitFor(row, 10, "the More menu has no Location and instruments row"))
        row.tap()
        XCTAssertTrue(waitFor(element("instruments.screen"), 10, "the Location and instruments screen did not open"))
        XCTAssertTrue(app.staticTexts["Location and instruments"].exists, "the screen has no title")
        XCTAssertTrue(app.staticTexts["Phone GPS"].exists, "the receiver card does not say Phone GPS")
        shot("instruments-open")

        // The phone's own GPS gives an accuracy, and nothing about satellites (iOS does not share them).
        let accuracy = element("instruments.phone_accuracy")
        XCTAssertTrue(waitFor(accuracy, 10, "the phone GPS card has no accuracy line"))
        let read = NSPredicate(format: "label BEGINSWITH '±'")
        wait(for: [XCTNSPredicateExpectation(predicate: read, object: accuracy)], timeout: 40)
        XCTAssertTrue(accuracy.label.hasPrefix("±"), "the phone's accuracy never showed: \(accuracy.label)")
        XCTAssertFalse(app.staticTexts["HDOP"].exists, "HDOP is shown for the phone's own GPS, which does not report it")
        XCTAssertTrue(app.staticTexts["No tracks yet."].exists, "a clean install lists tracks")

        // Switch the track log on: the first point lands, then switch it off and the track is offered.
        let toggle = element("instruments.track_switch")
        XCTAssertTrue(waitFor(toggle, 10, "the track log has no switch"))
        toggle.tap()
        dismissLocationAlert()
        let progress = element("instruments.track_progress")
        XCTAssertTrue(waitFor(progress, 20, "recording did not start"))
        let kept = NSPredicate(format: "label BEGINSWITH 'Recording: ' AND NOT (label BEGINSWITH 'Recording: 0 ')")
        wait(for: [XCTNSPredicateExpectation(predicate: kept, object: progress)], timeout: 60)
        XCTAssertFalse(progress.label.hasPrefix("Recording: 0 "), "no point was recorded: \(progress.label)")
        shot("instruments-recording")
        toggle.tap()
        XCTAssertTrue(waitFor(element("instruments.share"), 20, "the finished track is not offered as GPX"))
        XCTAssertFalse(progress.exists, "the progress line stays after the track log is off")
        shot("instruments-track-listed")
        element("instruments.share").tap()
        let sheet = app.otherElements["ActivityListView"]
        if !sheet.waitForExistence(timeout: 10) { note("The share sheet did not show an ActivityListView; check the shot.") }
        shot("instruments-share")
    }
}
