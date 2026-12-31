// SPDX-License-Identifier: AGPL-3.0-or-later
import UIKit
import XCTest

/// The field flows a person walks, driven through the real app in the simulator against the fixture portal.
///
/// A test that covers a bug we know about is wrapped in `XCTExpectFailure(strict: false)`: while the bug is open
/// the failure is expected and the run stays green, and when the fix lands the test simply passes. Delete the
/// wrapper then. Each wrapper names the bug, so the list of known gaps is greppable.
///
/// The simulator has no camera and no real GPS, so photos and receiver accuracy still need a phone.
final class FieldFlowTests: FieldUITestCase {
    /// Runs first (tests run in name order) and never fails. The first test of a run meets a cold simulator: the app's first
    /// launch, the first requests to the fixture portal and the first map draw all take far longer than later ones, and the
    /// Outbox test, which came first, flaked on sign-in and on opening the map (#1419). This walks the same path once, with
    /// generous waits and no asserts, so the tests that follow start warm. What it saw is written to the run's notes.
    func testAAWarmUpTheRunner() {
        // Not strict: a failed launch, a keyboard-focus miss or a tap on a row that is not hittable must not fail the run.
        let options = XCTExpectedFailure.Options()
        options.isStrict = false
        XCTExpectFailure("warm-up only", options: options) {
            let started = Date()
            app.launch()
            let field = portalField()
            guard field.waitForExistence(timeout: 120) else { note("Warm-up: the sign-in screen took over 120 s."); return }
            enter(Self.portal, into: field)
            let go = element("signin.button")
            if go.isHittable { go.tap() }
            let list = app.staticTexts["Fixture field survey"]
            guard list.waitForExistence(timeout: 120) else { note("Warm-up: sign-in did not reach the list in 120 s."); return }
            list.tap()
            let opened = element("capture.add").waitForExistence(timeout: 120)
            note("Warm-up took \(Int(Date().timeIntervalSince(started))) s (map \(opened ? "opened" : "did not open")).")
        }
    }


    func testSignInReachesTheCollectionsList() {
        launchAndSignIn()
        // Discovery, the token exchange and the collections list all went through the portal.
        let paths = FixtureHooks.requests().map(\.path)
        XCTAssertTrue(paths.contains { $0.hasSuffix("/openid-connect/token") }, "no token request reached the portal: \(paths)")
        XCTAssertTrue(paths.contains("/api/items"), "the collections list was never requested: \(paths)")
    }

    /// The portal is typed as 127.0.0.1 while the fixture names itself (and its sign-in server) localhost, so the hosts
    /// differ and the app asks "Sign in to this portal?" first. Cancel must leave the person on the sign-in screen, and
    /// Continue must go on and sign in (it once did nothing, because the alert closing counted as Cancel).
    func testTheSignInServerQuestionCancelsAndContinues() {
        app.launch()
        let field = portalField()
        XCTAssertTrue(waitFor(field, 90), "the sign-in screen did not appear")
        enter("https://127.0.0.1:8443", into: field)
        let go = element("signin.button")

        func pressSignIn() {
            if go.isHittable { go.tap() } else if app.keyboards.count > 0 { app.typeText("\n") }
        }
        let alert = app.alerts["Sign in to this portal?"]

        pressSignIn()
        XCTAssertTrue(alert.waitForExistence(timeout: 60), "the sign-in server question did not appear")
        shot("sign-in-question")
        alert.buttons["Cancel"].tap()
        XCTAssertTrue(waitForSheet(field, "Cancel should leave the person on the sign-in screen"), "Cancel should leave the person on the sign-in screen")
        XCTAssertFalse(app.staticTexts["Fixture field survey"].exists)
        XCTAssertFalse(element("signin.error").exists, "Cancel should not show an error")

        pressSignIn()
        XCTAssertTrue(alert.waitForExistence(timeout: 60), "the question should come back after Cancel")
        alert.buttons["Continue"].tap()
        XCTAssertTrue(app.staticTexts["Fixture field survey"].waitForExistence(timeout: 90), "Continue should sign in and reach the list")
        shot("collections-after-continue")
    }

    func testOpeningACollectionThatIsNotDownloadedShowsTheLiveMap() {
        launchAndSignIn()
        openMap()
        XCTAssertTrue(waitForSheet(app.buttons["Live"], "the map should say it is live from the portal"), "the map should say it is live from the portal")
        // The layer tiles are requested from the portal, not read from the phone.
        let tiles = FixtureHooks.requests().filter { $0.path.contains("/tile/") }
        XCTAssertFalse(tiles.isEmpty, "the live map never asked the portal for a tile")
    }

    /// A hands-free session started from More stays on while a point's form opens over the map and closes again.
    func testTheHandsFreeSessionSurvivesAPointForm() {
        launchAndSignIn()
        openMap()
        app.buttons["More"].tap()
        let row = element("more.voice_points")
        XCTAssertTrue(waitForSheet(row, "the More menu did not offer hands-free voice points"), "the More menu did not offer hands-free voice points")
        row.tap()
        // One point layer starts the session; several ask which first.
        let pick = button(startingWith: "Sample points")
        if waitFor(pick, 3) { pick.tap() }
        XCTAssertTrue(waitForSheet(element("voice.points.bar"), "the session bar did not appear"), "the session bar did not appear")
        startPointForm()
        // Name is required: a Submit with it empty is refused and the form stays open.
        let name = app.textFields.firstMatch
        if name.exists { enter("UI test point", into: name) }
        app.buttons["Submit"].tap()
        let formGone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: app.buttons["Submit"])
        XCTAssertEqual(XCTWaiter().wait(for: [formGone], timeout: 30), .completed, "the form did not close after Submit")
        XCTAssertTrue(waitFor(element("capture.add"), 30), "the map did not come back after Submit")
        XCTAssertTrue(element("voice.points.bar").exists, "the form's opening and closing ended the session")
        // While the session is on, the menu does not offer it again.
        let outbox = app.buttons["Outbox"]
        for attempt in 1...2 where !outbox.exists {
            app.buttons["More"].tap()
            if outbox.waitForExistence(timeout: 15) { break }
            shot("more-did-not-open-\(attempt)")
        }
        XCTAssertTrue(outbox.exists, "the More menu did not open")
        XCTAssertFalse(element("more.voice_points").exists, "the menu offered voice points while a session was on")
        // Leave the menu by opening "Saved today" and closing it: a swipe does not close a sheet on an iPad.
        app.buttons["Saved today"].tap()
        let close = app.buttons["Close"].firstMatch
        XCTAssertTrue(waitForSheet(close, "the saved-today list did not open"), "the saved-today list did not open")
        close.tap()
        // Both sheets must be gone before Stop is pressed: while one is up a press lands on its backdrop, not on Stop.
        let menuGone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: close)
        XCTAssertEqual(XCTWaiter().wait(for: [menuGone], timeout: 10), .completed, "the saved-today list did not close")
        element("voice.points.stop").tap()
        // The Stop button goes with the bar.
        let stopGone = XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: element("voice.points.stop"))
        XCTAssertEqual(XCTWaiter().wait(for: [stopGone], timeout: 5), .completed, "the Stop button stayed after Stop")
        // Stopped: the menu offers the session again, which it only does while none is on.
        app.buttons["More"].tap()
        if !waitFor(element("more.voice_points"), 10) { shot("voice-stop-failed") }
        XCTAssertTrue(element("more.voice_points").exists, "Stop did not end the session")
    }

    /// Tapping hands-free voice points when the phone cannot listen says why, in words, and starts nothing.
    func testHandsFreeVoiceSaysWhyItCannotStart() {
        for (outcome, words, settings) in [("denied", "speech recognition", true), ("nomic", "microphone", true), ("unavailable", "cannot listen", false), ("nolanguage", "offline English", false)] {
            app.launchEnvironment["GG_UITEST_VOICE"] = outcome
            launchAndSignIn()
            openMap()
            app.buttons["More"].tap()
            let row = element("more.voice_points")
            XCTAssertTrue(waitForSheet(row, "the More menu did not offer hands-free voice points (\(outcome))"), "the More menu did not offer hands-free voice points (\(outcome))")
            row.tap()
            let pick = button(startingWith: "Sample points")
            if waitFor(pick, 3) { pick.tap() }
            let alert = app.alerts.firstMatch
            XCTAssertTrue(waitForSheet(alert, "tapping voice points ended in silence (\(outcome))"), "tapping voice points ended in silence (\(outcome))")
            XCTAssertTrue(alert.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] %@", words)).count > 0, "the message did not say what is wrong (\(outcome))")
            XCTAssertEqual(alert.buttons["Open settings"].exists, settings, "the Settings button for \(outcome)")
            XCTAssertFalse(element("voice.points.bar").exists, "a session started anyway (\(outcome))")
            alert.buttons["Close"].tap()
            app.terminate()
        }
    }

    /// The hands-free voice screen as a spoken answer leaves it, with the speech source stubbed (a simulator has none):
    /// the words heard shown as they are said, the question just set lit with its badge, the next question outlined,
    /// and "Saved. Point N". Pictures of each state go to the screenshots for Matt; real speech is still his to check.
    func testHandsFreeVoiceScreenShowsWhatWasHeardAndWhereItWentInto() {
        app.launchEnvironment["GG_UITEST_VOICE"] = "show_voice_screen"
        launchAndSignIn()
        openMap()
        app.buttons["More"].tap()
        let row = element("more.voice_points")
        XCTAssertTrue(waitForSheet(row, "the More menu did not offer hands-free voice points"), "the More menu did not offer hands-free voice points")
        row.tap()
        let pick = button(startingWith: "Sample points")
        if waitFor(pick, 3) { pick.tap() }
        XCTAssertTrue(waitForSheet(element("voice.points.bar"), "the session bar did not appear"), "the session bar did not appear")
        startPointForm()
        XCTAssertTrue(waitFor(element("form.voice.heard"), 10), "the form did not show the words heard")
        XCTAssertTrue(waitFor(element("form.voice.justset"), 10), "the question just set was not marked")
        XCTAssertTrue(waitFor(element("form.voice.saved"), 10), "the form did not say which point was saved")
        shot("voice-screen-form")
        app.terminate()
    }

    /// The microphone gives out while a point's form is open: the form says listening stopped, and the map says it
    /// again, as an alert, once the form is closed (an alert cannot show from the map while the form covers it).
    func testHandsFreeStopWhileTheFormIsOpenIsSaid() {
        // Also with a form the recognizer cannot serve (no voiceable questions, or speech recognition unavailable): the
        // person is talking to that form too.
        for mode in ["stop_in_form", "stop_in_form_unsupported"] {
            app.launchEnvironment["GG_UITEST_VOICE"] = mode
            launchAndSignIn()
            openMap()
            app.buttons["More"].tap()
            let row = element("more.voice_points")
            XCTAssertTrue(waitForSheet(row, "the More menu did not offer hands-free voice points"), "the More menu did not offer hands-free voice points")
            row.tap()
            let pick = button(startingWith: "Sample points")
            if waitFor(pick, 3) { pick.tap() }
            XCTAssertTrue(waitForSheet(element("voice.points.bar"), "the session bar did not appear"), "the session bar did not appear")
            startPointForm()
            XCTAssertTrue(waitForSheet(element("voice.stopped"), "the form did not say that listening stopped"), "the form did not say that listening stopped")
            let name = app.textFields.firstMatch
            if name.exists { enter("UI test point", into: name) }
            app.buttons["Submit"].tap()
            let alert = app.alerts.firstMatch
            XCTAssertTrue(waitFor(alert, 30), "the stop was not said on the map once the form closed")
            XCTAssertTrue(alert.staticTexts["Voice points stopped"].exists, "the alert did not say the session stopped")
            XCTAssertFalse(element("voice.points.bar").exists, "the session stayed on with nothing listening")
            app.terminate()
        }
    }

    /// Listening stops while the map's own location alert is up: the stop is said right after that alert is closed.
    func testHandsFreeStopBehindTheLocationAlertIsStillSaid() {
        app.launchEnvironment["GG_UITEST_VOICE"] = "stop_with_locate_dialog"
        launchAndSignIn()
        openMap()
        app.buttons["More"].tap()
        let row = element("more.voice_points")
        XCTAssertTrue(waitForSheet(row, "the More menu did not offer hands-free voice points"), "the More menu did not offer hands-free voice points")
        row.tap()
        let pick = button(startingWith: "Sample points")
        if waitFor(pick, 3) { pick.tap() }
        let first = app.alerts.firstMatch
        XCTAssertTrue(waitForSheet(first, "the location alert did not show"), "the location alert did not show")
        // Give the stop time to arrive while that alert is still up.
        Thread.sleep(forTimeInterval: 3)
        XCTAssertFalse(first.staticTexts["Voice points stopped"].exists, "the stop replaced the location alert")
        first.buttons.firstMatch.tap()
        let stop = app.alerts.firstMatch
        XCTAssertTrue(waitForSheet(stop, "the stop was lost behind the location alert"), "the stop was lost behind the location alert")
        XCTAssertTrue(stop.staticTexts["Voice points stopped"].exists, "the alert after the location one did not say the session stopped")
        app.terminate()
    }

    /// Listening stops while a sheet of the map is up (the Layers sheet stands for any of them): the stop is said once
    /// the sheet has been closed, not lost under it.
    func testHandsFreeStopWhileASheetIsUpIsSaidAfterIt() {
        app.launchEnvironment["GG_UITEST_VOICE"] = "stop_with_sheet"
        launchAndSignIn()
        openMap()
        app.buttons["More"].tap()
        let row = element("more.voice_points")
        XCTAssertTrue(waitForSheet(row, "the More menu did not offer hands-free voice points"), "the More menu did not offer hands-free voice points")
        row.tap()
        let pick = button(startingWith: "Sample points")
        if waitFor(pick, 3) { pick.tap() }
        XCTAssertTrue(waitForSheet(element("voice.points.bar"), "the session bar did not appear"), "the session bar did not appear")
        app.buttons["Layers"].tap()
        let close = element("layers.close")
        XCTAssertTrue(waitForSheet(close, "the Layers sheet did not open"), "the Layers sheet did not open")
        Thread.sleep(forTimeInterval: 4)
        XCTAssertFalse(app.alerts.firstMatch.exists, "the stop was shown over the sheet")
        close.tap()
        let alert = app.alerts.firstMatch
        XCTAssertTrue(waitForSheet(alert, "the stop was lost behind the sheet"), "the stop was lost behind the sheet")
        XCTAssertTrue(alert.staticTexts["Voice points stopped"].exists, "the alert did not say the session stopped")
        app.terminate()
    }

    /// The location alert asked for while a sheet is up is held and shown once the sheet is closed (an alert asked for from
    /// under a sheet is dropped by SwiftUI). The test mode asks for it as the list sheet opens.
    func testTheLocationAlertAskedForUnderASheetIsShownAfterIt() {
        app.launchEnvironment["GG_UITEST_LOCATION"] = "ask_with_sheet"
        launchAndSignIn()
        openMap()
        let list = element("map.list")
        XCTAssertTrue(waitForSheet(list, "the map has no list button"), "the map has no list button")
        list.tap()
        let close = element("inview.close")
        XCTAssertTrue(waitForSheet(close, "the list sheet did not open"), "the list sheet did not open")
        // My location sits under the list sheet on a phone, so the alert is asked for by the test mode as the sheet opens.
        Thread.sleep(forTimeInterval: 2)
        XCTAssertFalse(app.alerts.firstMatch.exists, "the alert was asked for from under the sheet")
        close.tap()
        let alert = app.alerts.firstMatch
        XCTAssertTrue(waitForSheet(alert, "the location alert was lost: it was never shown after the sheet closed"), "the location alert was lost: it was never shown after the sheet closed")
        app.terminate()
    }

    /// A stop message and a location alert both wait behind the same sheet: once it is closed both are said, one after the
    /// other, and neither is lost.
    func testAStopAndALocationAlertBehindOneSheetAreBothSaid() {
        app.launchEnvironment["GG_UITEST_VOICE"] = "stop_with_sheet"
        app.launchEnvironment["GG_UITEST_LOCATION"] = "ask_with_sheet"
        launchAndSignIn()
        openMap()
        app.buttons["More"].tap()
        let row = element("more.voice_points")
        XCTAssertTrue(waitForSheet(row, "the More menu did not offer hands-free voice points"), "the More menu did not offer hands-free voice points")
        row.tap()
        let pick = button(startingWith: "Sample points")
        if waitFor(pick, 3) { pick.tap() }
        XCTAssertTrue(waitForSheet(element("voice.points.bar"), "the session bar did not appear"), "the session bar did not appear")
        let list = element("map.list")
        XCTAssertTrue(waitForSheet(list, "the map has no list button"), "the map has no list button")
        list.tap()
        let close = element("inview.close")
        XCTAssertTrue(waitForSheet(close, "the list sheet did not open"), "the list sheet did not open")
        // My location sits under the list sheet on a phone, so the alert is asked for by the test mode as the sheet opens.
        // The stop arrives about a second and a half after the sheet opened.
        Thread.sleep(forTimeInterval: 4)
        XCTAssertFalse(app.alerts.firstMatch.exists, "an alert was shown over the sheet")
        close.tap()
        let first = app.alerts.firstMatch
        XCTAssertTrue(waitForSheet(first, "neither alert was shown once the sheet was closed"), "neither alert was shown once the sheet was closed")
        // Both have one button here (no Settings): the one on screen is answered, then the other must follow.
        first.buttons.firstMatch.tap()
        let second = app.alerts.firstMatch
        XCTAssertTrue(waitForSheet(second, "the second alert was lost"), "the second alert was lost")
        app.terminate()
    }

    /// A sample point's details offer to add a visit (a related record). Related records had no simulator coverage.
    func testASamplePointOffersToAddARelatedVisit() {
        openPoolADetails(photos: 0)
        let add = app.buttons["related.add.visits"]
        XCTAssertTrue(waitFor(add, 30, "the details sheet offers no way to add a visit"))
        add.tap()
        XCTAssertTrue(waitFor(app.buttons["Submit"], 30), "the visit form did not open")
        let note = app.textFields.firstMatch
        if note.exists { enter("UI test visit", into: note) }
        app.buttons["Submit"].tap()
        // Back on the sample point's details, with the visit form gone.
        XCTAssertTrue(waitFor(app.staticTexts["Pool A"], 30), "the details did not come back after the visit was saved")
    }

    /// Listening stops while a visit's form is open over a point's details: the form says so, the details sheet comes back
    /// when it closes, and the map's message is said only once that sheet has been closed (never over it).
    func testAStopWhileARelatedFormIsOpenIsSaidAfterTheDetailsSheetIsClosed() {
        app.launchEnvironment["GG_UITEST_VOICE"] = "stop_in_form"
        openPoolADetails(photos: 0, handsFreeSession: true)
        let add = app.buttons["related.add.visits"]
        XCTAssertTrue(waitFor(add, 30, "the details sheet offers no way to add a visit"))
        add.tap()
        XCTAssertTrue(waitFor(element("voice.stopped"), 30), "the visit form did not say that listening stopped")
        let note = app.textFields.firstMatch
        if note.exists { enter("UI test visit", into: note) }
        app.buttons["Submit"].tap()
        XCTAssertTrue(waitFor(app.staticTexts["Pool A"], 30), "the details did not come back after the visit was saved")
        Thread.sleep(forTimeInterval: 3)
        XCTAssertFalse(app.alerts.firstMatch.exists, "the stop message was shown over the details sheet")
        let close = app.buttons["Close"].firstMatch
        XCTAssertTrue(waitForSheet(close, "the details sheet has no Close button"), "the details sheet has no Close button")
        close.tap()
        let alert = app.alerts.firstMatch
        XCTAssertTrue(waitFor(alert, 20), "the stop message was lost on the way back from the visit form")
        XCTAssertTrue(alert.staticTexts["Voice points stopped"].exists, "the alert did not say the session stopped")
    }

    /// With several pictures the larger view moves between them by swipe and by the arrows.
    func testThePhotoViewerSwipesBetweenPictures() {
        openPoolADetails(photos: 3)
        element("feature.photo.loaded.0").tap()
        XCTAssertTrue(waitFor(element("feature.photo.viewer"), 15, "the larger view did not open"))
        XCTAssertTrue(waitFor(app.staticTexts["1 / 3"], 10, "the larger view does not start on the first picture"))
        element("feature.photo.viewer").swipeLeft()
        XCTAssertTrue(waitFor(app.staticTexts["2 / 3"], 10, "swiping left did not show the second picture"))
        element("feature.photo.previous").tap()
        XCTAssertTrue(waitFor(app.staticTexts["1 / 3"], 10, "the previous arrow did not go back"))
        element("feature.photo.next").tap()
        XCTAssertTrue(waitFor(app.staticTexts["2 / 3"], 10, "the next arrow did not move on"))
        shot("photo-viewer-second")
    }


    /// Opens the live map, taps the one feature and waits for its details sheet with `photos` pictures in the strip.
    private func openPoolADetails(photos: Int, handsFreeSession: Bool = false) {
        // The portal says the feature has one attachment, a small picture: the sheet shows it, the edit form counts it.
        FixtureHooks.call("set", query: "attachments=\(photos)")
        launchAndSignIn()
        openMap()
        if handsFreeSession {
            app.buttons["More"].tap()
            let row = element("more.voice_points")
            XCTAssertTrue(waitForSheet(row, "the More menu did not offer hands-free voice points"), "the More menu did not offer hands-free voice points")
            row.tap()
            let pick = button(startingWith: "Sample points")
            if waitFor(pick, 3) { pick.tap() }
            XCTAssertTrue(waitForSheet(element("voice.points.bar"), "the session bar did not appear"), "the session bar did not appear")
        }
        // Centre the camera on the one point, so the tap goes where it is drawn.
        app.buttons["Layers"].tap()
        let zoom = app.buttons["Zoom to Sample points"]
        XCTAssertTrue(waitForSheet(zoom, "the Layers sheet has no zoom button for Sample points"), "the Layers sheet has no zoom button for Sample points")
        zoom.tap()
        sleep(5)
        shot("centred-on-point")
        // The camera does not move to the point on the runner, so tap where the one point is drawn: in the 402 x 874 pt
        // window it sits at about (30, 408) when the map shows the whole world.
        // On the iPad simulator the window is 3:4, so the whole-world view puts the point elsewhere: about 22% across and
        // 42.5% down (read off the iPad run's screenshot).
        let isPad = UIDevice.current.userInterfaceIdiom == .pad
        let point = app.coordinate(withNormalizedOffset: isPad ? CGVector(dx: 0.217, dy: 0.425) : CGVector(dx: 30.0 / 402.0, dy: 408.0 / 874.0))
        var opened = false
        var tapsNeeded = 0
        // The point may not be drawn yet on a slow runner: tap, wait, and tap again.
        for attempt in 1...3 where !opened {
            tapsNeeded = attempt
            point.tap()
            // With the map showing the whole world the point, the reach and the site all sit under the finger, so the
            // "What is here" list comes up first: pick Pool A from it.
            let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'map.under_tap.' AND label CONTAINS 'Pool A'")).firstMatch
            if row.waitForExistence(timeout: 5) {
                // A tap picks the row; Details opens the record.
                row.tap()
                let details = app.buttons["map.under_tap.details"]
                if details.waitForExistence(timeout: 5) { details.tap() }
            }
            opened = app.staticTexts["Pool A"].waitForExistence(timeout: 10)
            shot("after-tap-\(attempt)")
        }
        XCTAssertTrue(opened, "the details sheet for Pool A did not open")
        // A pass that needed a second tap is not a clean pass: say so in result.txt, so a "taps do nothing" bug cannot hide here.
        if tapsNeeded > 1 { note("WARNING: the feature tap needed \(tapsNeeded) attempts to open the details sheet. The first tap did nothing; check whether the point was drawn yet or whether taps are broken.") }
        // A record with no pictures has no count and no strip to wait for.
        guard photos > 0 else { return }
        XCTAssertTrue(waitFor(app.staticTexts.matching(NSPredicate(format: "label CONTAINS 'photo'")).firstMatch, 30, "the details sheet shows no picture count"))
        // The picture itself must come through the portal's download route (the fixture refuses it without the token).
        XCTAssertTrue(waitFor(element("feature.photo.loaded.0"), 30, "the picture did not load (a failed tile reads feature.photo.failed.0)"))
        shot("details-photo-strip")
    }

    /// Tapping a feature on the live map reads it from the portal and opens its details (PR #1273 fixes a phone-only failure of this).
    func testTappingAFeatureOnTheLiveMapOpensItsDetails() {
        openPoolADetails(photos: 1)
        // Delete the picture from the larger view: it leaves the strip at once and the portal is asked to delete it.
        element("feature.photo.loaded.0").tap()
        let deleteButton = app.buttons["Delete"].firstMatch
        XCTAssertTrue(waitFor(deleteButton, 15, "the larger view has no Delete"))
        deleteButton.tap()
        let sheetDelete = app.sheets.buttons["Delete"]
        let confirm = sheetDelete.waitForExistence(timeout: 10) ? sheetDelete : app.buttons.matching(identifier: "Delete").allElementsBoundByIndex.last ?? sheetDelete
        XCTAssertTrue(waitFor(confirm, 10, "Delete did not ask to confirm"))
        confirm.tap()
        let gone = NSPredicate(format: "exists == false")
        wait(for: [XCTNSPredicateExpectation(predicate: gone, object: element("feature.photo.loaded.0"))], timeout: 15)
        let deleted = (0..<30).contains { _ in
            sleep(1)
            return FixtureHooks.requests().contains { $0.method == "DELETE" && $0.path.contains("/attachments/") && $0.status == 204 }
        }
        if !deleted {
            let seen = FixtureHooks.requests().filter { $0.method != "GET" }.map { "\($0.method) \($0.path.suffix(60)) \($0.status)" }
            note("DIAGNOSTIC: no accepted attachment delete. Non-GET requests seen: \(seen)")
        }
        XCTAssertTrue(deleted, "the portal was never asked to delete the picture (or refused)")
        shot("picture-deleted")
        // Editing the record offers its own Photos section too, and the way to add one.
        let edit = app.buttons["Edit"]
        XCTAssertTrue(waitFor(edit, 10, "the details sheet has no Edit button"))
        edit.tap()
        // The fixture form has a photo question, which takes new photos; the record's own photos are listed apart from it.
        XCTAssertTrue(app.staticTexts["Photo"].waitForExistence(timeout: 20), "the edit form has no photo question")
        shot("edit-attachments-section")
        XCTAssertTrue(app.buttons["From gallery"].exists, "the edit form's photo question has no way to add a picture")
        XCTAssertTrue(waitFor(app.staticTexts["Other photos on this record"], 20, "the edit form does not list the photos the record has"))
    }

    /// Editing a record that already holds files: each is listed by name with Remove, Remove asks first, Keep leaves it, and
    /// saving sends the list that is left (the portal is asked nothing before Save).
    func testAStoredFileIsRemovedOnlyAfterTheConfirmAndTheSave() {
        FixtureHooks.call("set", query: "storedfiles=2")
        openPoolADetails(photos: 0)
        let edit = app.buttons["Edit"]
        XCTAssertTrue(waitFor(edit, 10, "the details sheet has no Edit button"))
        edit.tap()
        let remove = element("form.stored.remove.doc.0")
        for _ in 0..<6 where !remove.exists { app.swipeUp() }
        XCTAssertTrue(waitFor(remove, 20, "the edit form does not list the stored files with a Remove"))
        // Listed with their Remove, but their names can still be on their way on a slow runner: wait for each.
        XCTAssertTrue(waitForSheet(app.staticTexts["survey-1.pdf"], "the stored files are not listed by name") && waitForSheet(app.staticTexts["survey-2.pdf"], "the stored files are not listed by name"), "the stored files are not listed by name")
        shot("stored-files-listed")
        // Keep leaves the file where it is.
        remove.tap()
        XCTAssertTrue(waitFor(app.alerts.staticTexts["Remove this file?"], 10, "Remove did not ask first"))
        shot("stored-file-remove-asks")
        app.alerts.buttons["Keep"].tap()
        XCTAssertTrue(app.staticTexts["survey-1.pdf"].waitForExistence(timeout: 5), "Keep took the file off")
        // Remove takes it off the list, but nothing has gone to the portal.
        remove.tap()
        XCTAssertTrue(waitFor(app.alerts.buttons["Remove"], 10, "the second Remove did not ask"))
        app.alerts.buttons["Remove"].tap()
        let gone = NSPredicate(format: "exists == false")
        wait(for: [XCTNSPredicateExpectation(predicate: gone, object: app.staticTexts["survey-1.pdf"])], timeout: 10)
        XCTAssertTrue(app.staticTexts["survey-2.pdf"].exists, "the other file went too")
        shot("stored-file-removed")
        XCTAssertFalse(FixtureHooks.requests().contains { $0.method == "PATCH" }, "the portal was changed before Save")
        // An edit's button says what it does, as on Android.
        app.buttons["Save changes"].tap()
        XCTAssertTrue(waitFor(element("capture.add"), 30), "the form did not close after Save changes")
        let patched = (0..<30).contains { _ in
            sleep(1)
            return FixtureHooks.requests().contains { $0.method == "PATCH" && $0.status == 200 }
        }
        XCTAssertTrue(patched, "the edit was never sent")
        // What was sent names exactly the file that stayed: the removed one is not in the list.
        let sent = FixtureHooks.requests().filter { $0.method == "PATCH" && $0.status == 200 }.compactMap { $0.body }
        let docs = sent.compactMap { body -> [[String: Any]]? in
            guard let data = body.data(using: .utf8), let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
            return ((json["properties"] as? [String: Any]) ?? json)["doc"] as? [[String: Any]]
        }
        XCTAssertTrue(docs.contains { $0.map { $0["name"] as? String } == ["survey-2.pdf"] }, "the update did not carry exactly the file that stayed: \(sent)")
    }

    /// A slider adjusted the way VoiceOver does it (no finger down, no lift) must still be an answer: it is kept in the
    /// draft, and the draft opens again with the value in place instead of "not answered".
    func testASliderAdjustedLikeVoiceOverIsKeptInTheDraft() {
        FixtureHooks.call("set", query: "slider=1")
        launchAndSignIn()
        openMap()
        startPointForm()
        let slider = element("form.slider.ratio")
        for _ in 0..<8 where !slider.isHittable { app.swipeUp() }
        XCTAssertTrue(waitFor(slider, 10, "the form has no slider question"))
        let value = element("form.slider.value.ratio")
        slider.adjust(toNormalizedSliderPosition: 0.5)
        let numeric = NSPredicate(format: "label MATCHES '[0-9.]+'")
        wait(for: [XCTNSPredicateExpectation(predicate: numeric, object: value)], timeout: 10)
        XCTAssertNotNil(Double(value.label), "the slider shows no value after an adjust: \(value.label)")
        shot("slider-adjusted")
        // Save the draft by hand, leave the form, and open the draft again from the map.
        let save = element("form.save_draft")
        for _ in 0..<8 where !save.isHittable { app.swipeUp() }
        XCTAssertTrue(waitFor(save, 10, "the form has no Save draft"))
        save.tap()
        sleep(2)
        let back = app.buttons["Back"].firstMatch
        XCTAssertTrue(waitFor(back, 10, "the form has no Back"))
        back.tap()
        let chip = app.buttons["Drafts"]
        XCTAssertTrue(waitFor(chip, 20, "the map does not offer the saved draft"))
        chip.tap()
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Sample points'")).firstMatch
        XCTAssertTrue(waitFor(row, 15, "the drafts list has no row for the draft"))
        row.tap()
        let carryOn = element("draft.continue")
        if carryOn.waitForExistence(timeout: 5) { carryOn.tap() } else if app.buttons["Edit"].exists { app.buttons["Edit"].tap() }
        let again = element("form.slider.ratio")
        for _ in 0..<8 where !again.isHittable { app.swipeUp() }
        XCTAssertTrue(waitFor(again, 30, "the draft did not open again with its slider"))
        let kept = element("form.slider.value.ratio")
        XCTAssertNotNil(Double(kept.label), "the draft lost the slider's answer: \(kept.label)")
        shot("slider-kept-in-draft")
    }

    /// The hotspot tests below share one open form for several checks each (opening the form is most of their time), with a
    /// Clear between steps, and every check carries its own message so a failure still names the case. They go on after a
    /// failed check, so one run shows every case that is wrong. Each one notes where the picture and the point were before and
    /// after its gesture, and which recognizer took the touch, so a failure says where the touch went.

    /// The slow-drag band of the screen in which a touch is neither under the footer nor at the edge.
    private var hotspotBand: (top: CGFloat, bottom: CGFloat, mid: CGFloat) {
        let screen = app.frame
        let top = screen.minY + 150, bottom = screen.maxY - 200
        return (top, bottom, (top + bottom) / 2)
    }

    /// Drags the form from a spot beside the picture (not on it), so the drag does not depend on what is under test.
    @discardableResult
    private func hotspotDragBeside(_ picture: XCUIElement, by dy: CGFloat, velocity: XCUIGestureVelocity, hold: TimeInterval) -> Bool {
        let screen = app.frame
        let side = picture.frame.maxX + 10 < screen.maxX - 4 ? picture.frame.maxX + 10 : picture.frame.minX - 10
        let start = screenPoint(CGPoint(x: side, y: hotspotBand.mid))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: dy)), withVelocity: velocity, thenHoldForDuration: hold)
        // Measured only once the form has stopped moving, so a bounce at the end of a scroll is not counted as a scroll.
        return waitUntilStill(picture)
    }

    /// Brings the spot at `y()` (a point on the screen that moves with the form) to the middle of the screen, with slow drags
    /// that start beside the picture. Flicks can leave it under the footer or at the screen's edge.
    private func hotspotBring(_ picture: XCUIElement, to y: () -> CGFloat) {
        let band = hotspotBand
        for _ in 0..<4 {
            let want = band.mid - y()
            if abs(want) < 60 { break }
            let dy = min(band.bottom - band.mid - 20, max(band.top - band.mid + 20, min(250, max(-250, want))))
            hotspotDragBeside(picture, by: dy, velocity: 200, hold: 0.3)
        }
    }

    /// Opens the form with the hotspot question, scrolls to its picture and brings the spot for the first point (60 percent
    /// down) to the middle of the screen. Places nothing.
    private func hotspotOpen() -> XCUIElement {
        continueAfterFailure = true
        FixtureHooks.call("set", query: "hotspot=1")
        launchAndSignIn()
        openMap()
        startPointForm()
        let picture = element("form.hotspot.picture.spot")
        // Scroll the form until the picture can be touched, as the slider test does (the form is a sheet, not the whole screen).
        for _ in 0..<8 where !picture.isHittable { app.swipeUp() }
        XCTAssertTrue(waitFor(picture, 10, "the form has no hotspot picture"))
        XCTAssertTrue(picture.isHittable, "the picture cannot be touched")
        // The swipes above leave the form coasting and bouncing back from the end for a moment; a touch then lands on a
        // picture that is still moving.
        XCTAssertTrue(waitUntilStill(picture), "the picture never stopped moving")
        hotspotBring(picture) { picture.frame.minY + picture.frame.height * 0.6 }
        note("hotspot open: picture \(picture.frame), spot at y \(picture.frame.minY + picture.frame.height * 0.6), screen \(app.frame)")
        return picture
    }

    /// A tap at 50 percent across and 60 percent down places the first point; the point must be a marker-sized element there,
    /// not the whole picture (a gesture aimed at its middle would otherwise land on bare picture and a failure would look like
    /// the point ignoring the touch).
    private func hotspotPlaceFirst(_ picture: XCUIElement) -> XCUIElement {
        picture.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.6)).tap()
        let marker = element("form.hotspot.point.spot.1")
        XCTAssertTrue(waitFor(marker, 10, "a tap on the picture placed no point"))
        XCTAssertTrue(waitUntilStill(picture), "the picture moved after the first point was placed")
        XCTAssertEqual(marker.frame.width, 28, accuracy: 4, "the point's frame is not marker sized: \(marker.frame)")
        XCTAssertEqual(marker.frame.height, 28, accuracy: 4, "the point's frame is not marker sized: \(marker.frame)")
        XCTAssertEqual(marker.frame.midX, picture.frame.minX + picture.frame.width * 0.5, accuracy: 6, "the point is not where it was placed: \(marker.frame)")
        XCTAssertEqual(marker.frame.midY, picture.frame.minY + picture.frame.height * 0.6, accuracy: 6, "the point is not where it was placed: \(marker.frame)")
        return marker
    }

    private func hotspotReady() -> (picture: XCUIElement, marker: XCUIElement) {
        let picture = hotspotOpen()
        return (picture, hotspotPlaceFirst(picture))
    }

    /// Clear, then place the first point again, so the next check starts from the same picture. Brings the spot back to the
    /// middle first if an earlier check left the form somewhere else.
    private func hotspotReset(_ picture: XCUIElement) -> XCUIElement {
        hotspotBring(picture) { picture.frame.minY + picture.frame.height * 0.6 }
        let clear = element("form.hotspot.clear.spot")
        if clear.waitForExistence(timeout: 5) { clear.tap() }
        let deadline = Date().addingTimeInterval(10)
        while Date() < deadline, !hotspotLabels().isEmpty { Thread.sleep(forTimeInterval: 0.2) }
        XCTAssertTrue(hotspotLabels().isEmpty, "Clear left points behind: \(hotspotLabels())")
        _ = waitUntilStill(picture)
        // Clear can change the form's height and scroll it: bring the spot back to the middle before the point is placed again.
        hotspotBring(picture) { picture.frame.minY + picture.frame.height * 0.6 }
        return hotspotPlaceFirst(picture)
    }

    /// Every point's label, in order, so a point that landed where it should not shows its percentages.
    private func hotspotLabels() -> [String] {
        element("form.input.spot").descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'form.hotspot.point.spot.'"))
            .allElementsBoundByIndex.map { $0.label }
    }

    private func hotspotNote(_ when: String, _ picture: XCUIElement, _ marker: XCUIElement) {
        // The app (a debug build) keeps a line for every touch saying which recognizer took it.
        let touches = element("form.hotspot.touchlog.spot")
        let took = touches.exists ? touches.label : "(no touch log)"
        note("hotspot \(when): picture \(picture.frame) hittable \(picture.isHittable); marker \(marker.frame) hittable \(marker.isHittable); points \(hotspotLabels()); touches: \(took)")
    }

    /// A place on the screen, in the screen's own points.
    private func screenPoint(_ p: CGPoint) -> XCUICoordinate {
        app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: p.x - app.frame.minX, dy: p.y - app.frame.minY))
    }

    /// Touches on and near a point. A tap on a point (within its 22 pt reach) places nothing, moves nothing and scrolls nothing;
    /// a tap 18 pt away is still on it; a tap 40 pt away places a point; a drag that starts 18 pt away takes the point and it
    /// keeps its place under the finger.
    func testTouchesOnAndNearAPointOnThePicture() {
        let (picture, first) = hotspotReady()
        var marker = first

        // 1. A tap on the point.
        let before = marker.label
        let top = picture.frame.minY
        hotspotNote("before the tap on the point", picture, marker)
        marker.tap()
        hotspotNote("after the tap on the point", picture, marker)
        XCTAssertEqual(marker.label, before, "[tap on the point] it moved the point; points now \(hotspotLabels())")
        XCTAssertEqual(hotspotLabels().count, 1, "[tap on the point] it placed another point; points now \(hotspotLabels())")
        XCTAssertEqual(picture.frame.minY, top, accuracy: 1, "[tap on the point] it scrolled the form")

        // 2. A tap 18 pt from the point is on the point.
        screenPoint(CGPoint(x: marker.frame.midX + 18, y: marker.frame.midY)).tap()
        Thread.sleep(forTimeInterval: 1)
        hotspotNote("after the tap 18 pt away", picture, marker)
        XCTAssertEqual(hotspotLabels().count, 1, "[tap 18 pt from the point] it placed another point; points now \(hotspotLabels())")
        XCTAssertEqual(marker.label, before, "[tap 18 pt from the point] it moved the point; points now \(hotspotLabels())")

        // 3. A tap 40 pt from the point places a second one.
        screenPoint(CGPoint(x: marker.frame.midX + 40, y: marker.frame.midY)).tap()
        XCTAssertTrue(waitFor(element("form.hotspot.point.spot.2"), 10, "[tap 40 pt from the point] it placed nothing"))
        hotspotNote("after the tap 40 pt away", picture, marker)
        XCTAssertEqual(hotspotLabels().count, 2, "[tap 40 pt from the point] points now \(hotspotLabels())")

        // 4. A drag that starts 18 pt from the point takes it, and it keeps its place under the finger.
        marker = hotspotReset(picture)
        let dragBefore = marker.label
        let centreBefore = CGPoint(x: marker.frame.midX, y: marker.frame.midY)
        let topBefore = picture.frame.minY
        hotspotNote("before the drag from 18 pt away", picture, marker)
        let start = screenPoint(CGPoint(x: marker.frame.midX + 18, y: marker.frame.midY))
        start.press(forDuration: 0.3, thenDragTo: start.withOffset(CGVector(dx: -50, dy: -20)), withVelocity: 150, thenHoldForDuration: 0.1)
        wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "label != %@", dragBefore), object: marker)], timeout: 10)
        hotspotNote("after the drag from 18 pt away", picture, marker)
        XCTAssertNotEqual(marker.label, dragBefore, "[drag from 18 pt] the point did not move: \(hotspotLabels())")
        XCTAssertEqual(marker.frame.midX, centreBefore.x - 50, accuracy: 8, "[drag from 18 pt] the point jumped under the finger: marker \(marker.frame), was \(centreBefore)")
        XCTAssertEqual(marker.frame.midY, centreBefore.y - 20, accuracy: 8, "[drag from 18 pt] the point jumped under the finger: marker \(marker.frame), was \(centreBefore)")
        XCTAssertEqual(hotspotLabels().count, 1, "[drag from 18 pt] a second point appeared: \(hotspotLabels())")
        XCTAssertEqual(picture.frame.minY, topBefore, accuracy: 1, "[drag from 18 pt] the form scrolled while the point was dragged")
    }

    /// Dragging a point, held a moment first as a finger is, and flicking it with no hold at all, each moves the point and leaves
    /// the form where it was.
    func testDraggingAndFlickingAPointMovesItAndDoesNotScrollTheForm() {
        let (picture, first) = hotspotReady()
        var marker = first

        // 1. Held a moment, then dragged.
        var before = marker.label
        var top = picture.frame.minY
        hotspotNote("before the drag", picture, marker)
        var start = marker.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.4, thenDragTo: start.withOffset(CGVector(dx: -40, dy: -20)), withVelocity: 150, thenHoldForDuration: 0.1)
        wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "label != %@", before), object: marker)], timeout: 10)
        hotspotNote("after the drag", picture, marker)
        XCTAssertNotEqual(marker.label, before, "[drag] the point did not move: \(hotspotLabels())")
        XCTAssertEqual(picture.frame.minY, top, accuracy: 1, "[drag] the form scrolled while the marker was dragged")
        shot("hotspot-dragged")

        // 2. A quick flick.
        marker = hotspotReset(picture)
        before = marker.label
        top = picture.frame.minY
        hotspotNote("before the flick", picture, marker)
        start = marker.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 30, dy: 15)), withVelocity: 600, thenHoldForDuration: 0.05)
        wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "label != %@", before), object: marker)], timeout: 10)
        hotspotNote("after the flick", picture, marker)
        XCTAssertNotEqual(marker.label, before, "[flick] a quick flick on the point did not move it: \(hotspotLabels())")
        XCTAssertEqual(picture.frame.minY, top, accuracy: 1, "[flick] the form scrolled during a quick flick on the point")
    }

    /// A swipe that starts on the picture still scrolls the form, from bare picture far from any point and from 30 pt beside a
    /// point (outside its 22 pt reach). The form may be at the top or the bottom of its scrolling, where a swipe only bounces,
    /// so a swipe from beside the picture first shows the form can scroll. If it cannot at this size, the test is skipped and
    /// says so.
    func testSwipesStartingOnThePictureScrollTheFormExceptFromAPoint() throws {
        let (picture, marker) = hotspotReady()
        let band = hotspotBand
        var control: CGFloat = 0
        for dy in [CGFloat(-120), CGFloat(120)] {
            let before = picture.frame.minY
            hotspotDragBeside(picture, by: dy, velocity: 600, hold: 0.05)
            control = picture.frame.minY - before
            if abs(control) > 40 { break }
        }
        note("hotspot swipe control: a swipe beside the picture moved the form by \(control) pt (screen \(app.frame), picture \(picture.frame))")
        if abs(control) <= 40 {
            throw XCTSkip("SKIPPED: the form cannot be scrolled at this size (a swipe beside the picture moved it \(control) pt), so there is nothing for the picture to swallow")
        }

        func swipe(_ name: String, from startX: () -> CGFloat) {
            hotspotBring(picture) { marker.frame.midY }
            XCTAssertTrue(marker.frame.midY > band.top && marker.frame.midY < band.bottom, "[\(name)] could not bring the point into view: marker \(marker.frame), screen \(app.frame)")
            let from = CGPoint(x: startX(), y: marker.frame.midY)
            hotspotNote("before the swipe (\(name)) from \(from)", picture, marker)
            let labelsBefore = hotspotLabels()
            var scrolled: CGFloat = 0
            var settled = true
            for dy in [CGFloat(-150), CGFloat(150)] {
                let before = picture.frame.minY
                let start = screenPoint(from)
                start.press(forDuration: 0.05, thenDragTo: start.withOffset(CGVector(dx: 0, dy: dy)), withVelocity: 600, thenHoldForDuration: 0.05)
                settled = waitUntilStill(picture)
                scrolled = picture.frame.minY - before
                hotspotNote("after the swipe (\(name)) \(dy)", picture, marker)
                if abs(scrolled) > 40 { break }
            }
            XCTAssertTrue(settled, "[\(name)] the form kept moving after the swipe, so the distance cannot be trusted")
            XCTAssertGreaterThan(abs(scrolled), 40, "[\(name)] a swipe starting on the picture at \(from) did not scroll the form (a swipe beside it moved it \(control) pt)")
            XCTAssertEqual(hotspotLabels(), labelsBefore, "[\(name)] a swipe on the picture placed or moved a point: \(hotspotLabels())")
        }

        swipe("swipe from bare picture") { picture.frame.minX + picture.frame.width * 0.12 }
        swipe("swipe 30 pt from the point") { marker.frame.midX - 30 }
    }

    /// The first tap on a layer row in the Add picker chooses it, with no second try (the helper that starts a point form taps
    /// again if the placing bar is slow, which would hide a row that ignores its first tap). The picker is still before the tap.
    func testTheFirstTapOnALayerRowChoosesIt() {
        launchAndSignIn()
        openMap()
        element("capture.add").tap()
        let pick = button(startingWith: "Sample points")
        XCTAssertTrue(waitFor(pick, 15), "the layer picker did not list Sample points")
        XCTAssertTrue(waitUntilStill(pick), "the layer picker kept moving")
        dismissLocationAlert()
        pick.tap()
        dismissLocationAlert()
        XCTAssertTrue(waitFor(app.buttons["Crosshair"], 20), "the first tap on the layer row did not open the placing bar")
        shot("placing-after-one-tap")
    }

    /// The Draw button must never go dead: a tap opens the drawing screen, every time, with no second try. (A Dec 30 run
    /// saw Draw take its tap and open nothing, and stay dead until the form was reopened.) Open and leave five times in a
    /// row, tapping at once each time; a tap that opens nothing fails the test.
    func testDrawAlwaysOpensTheDrawingScreenOnTheFirstTap() {
        FixtureHooks.call("set", query: "sketch=1")
        launchAndSignIn()
        openMap()
        startPointForm()
        let open = element("form.sketch.open.plan")
        for _ in 0..<8 where !open.isHittable { app.swipeUp() }
        XCTAssertTrue(waitFor(open, 10, "the form has no sketch question"))
        let canvas = element("form.sketch.canvas.plan")
        for round in 1...5 {
            open.tap()
            XCTAssertTrue(canvas.waitForExistence(timeout: 10), "round \(round): Draw took the tap and the drawing screen did not open")
            element("form.sketch.back.plan").tap()
            wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: canvas)], timeout: 10)
            XCTAssertTrue(open.waitForExistence(timeout: 10), "round \(round): the form lost its Draw button")
        }
    }

    /// Draw, Done, reopen for Edit, add a stroke: the first drawing is still there afterwards (Edit draws on top of it, it does
    /// not start from a blank page).
    func testEditingASketchKeepsTheEarlierDrawing() {
        FixtureHooks.call("set", query: "sketch=1")
        launchAndSignIn()
        openMap()
        startPointForm()
        let open = element("form.sketch.open.plan")
        for _ in 0..<8 where !open.isHittable { app.swipeUp() }
        XCTAssertTrue(waitFor(open, 10, "the form has no sketch question"))
        open.tap()
        let canvas = element("form.sketch.canvas.plan")
        XCTAssertTrue(waitFor(canvas, 15, "the drawing screen did not open"))
        func stroke(from a: CGVector, to b: CGVector) {
            canvas.coordinate(withNormalizedOffset: a).press(forDuration: 0.05, thenDragTo: canvas.coordinate(withNormalizedOffset: b))
        }
        stroke(from: CGVector(dx: 0.1, dy: 0.2), to: CGVector(dx: 0.9, dy: 0.2))
        element("form.sketch.done.plan").tap()
        let preview = element("form.sketch.picture.plan")
        XCTAssertTrue(waitFor(preview, 20, "Done did not save a picture"))
        sleep(1)
        let first = darkPixels(preview.screenshot().image)
        XCTAssertGreaterThan(first, 50, "the first drawing shows no ink")
        let edit = element("form.sketch.open.plan")
        for _ in 0..<4 where !edit.isHittable { app.swipeUp() }
        edit.tap()
        XCTAssertTrue(waitFor(canvas, 15, "the drawing screen did not open again"))
        // The canvas ignores touches until the saved drawing has loaded, and Done stays off until then: wait for Done to be
        // enabled before drawing, or the stroke is lost.
        let done = element("form.sketch.done.plan")
        XCTAssertTrue(waitFor(done, 10, "no Done on the second go"))
        wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "isEnabled == true"), object: done)], timeout: 15)
        XCTAssertTrue(done.isEnabled, "the saved drawing did not load")
        stroke(from: CGVector(dx: 0.1, dy: 0.8), to: CGVector(dx: 0.9, dy: 0.8))
        done.tap()
        // The picture from the first round still exists, so wait for the drawing screen to close, then read the ink until it
        // has grown (the new picture decodes after the screen is gone).
        wait(for: [XCTNSPredicateExpectation(predicate: NSPredicate(format: "exists == false"), object: canvas)], timeout: 15)
        XCTAssertTrue(waitFor(preview, 20, "the second Done did not save"))
        var second = 0
        for _ in 0..<20 {
            second = darkPixels(preview.screenshot().image)
            if Double(second) > Double(first) * 1.5 { break }
            usleep(500_000)
        }
        XCTAssertGreaterThan(second, first, "the second drawing has no more ink than the first")
        XCTAssertGreaterThan(Double(second), Double(first) * 1.5, "the earlier drawing is missing: the second picture has only about one stroke of ink (\(first) then \(second))")
        shot("sketch-edited")
    }

    /// Pixels that are dark ink (the pen colour), so two screenshots of the same preview can be compared by how much was drawn.
    private func darkPixels(_ image: UIImage) -> Int {
        guard let cg = image.cgImage else { return 0 }
        let w = cg.width, h = cg.height
        var data = [UInt8](repeating: 0, count: w * h * 4)
        guard let ctx = CGContext(data: &data, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                                  space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return 0 }
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
        var n = 0
        var i = 0
        while i < data.count { if data[i] < 90 && data[i + 1] < 90 && data[i + 2] < 100 { n += 1 }; i += 4 }
        return n
    }

    /// A form with a photo question adds photos there (library pick; the simulator has no camera), not in a second Photos section.
    func testAFormWithAPhotoQuestionHasOnePlaceToAddPhotos() {
        launchAndSignIn()
        openMap()
        startPointForm()
        // The fixture form has a photo question: the one place to add photos, with no second Photos section below it.
        XCTAssertTrue(app.staticTexts["Photo"].waitForExistence(timeout: 5), "no photo question in the form")
        shot("attachments-section")
        XCTAssertTrue(app.buttons["From gallery"].exists, "the photo question has no way to add a picture")
        XCTAssertFalse(app.staticTexts["Photos"].exists, "a second Photos section is offered under the form's photo question")
    }

    /// A Location question can be placed on a map: Pick on map opens the map with a cross, Use this spot fills the
    /// latitude and longitude, and the form is still there (the map cover closed and left nothing behind).
    func testALocationQuestionCanBePlacedOnAMap() {
        launchAndSignIn()
        openMap()
        startPointForm()
        let pick = element("form.geo.map")
        for _ in 0..<6 where !pick.isHittable { app.swipeUp() }
        XCTAssertTrue(waitFor(pick, 10, "the Location question has no Pick on map button"))
        pick.tap()
        let use = element("form.pickmap.use")
        XCTAssertTrue(waitFor(use, 30, "the map did not open"))
        // Use this spot is on once the map has told where its middle is.
        let ready = NSPredicate(format: "isEnabled == true")
        wait(for: [XCTNSPredicateExpectation(predicate: ready, object: use)], timeout: 30)
        shot("pick-on-map")
        use.tap()
        let lat = app.textFields["Latitude"]
        XCTAssertTrue(waitFor(lat, 20, "the form did not come back after Use this spot"))
        let filled = NSPredicate(format: "value != nil AND value != 'Latitude' AND value != ''")
        wait(for: [XCTNSPredicateExpectation(predicate: filled, object: lat)], timeout: 10)
        XCTAssertNotNil(Double(lat.value as? String ?? ""), "latitude was not filled: \(String(describing: lat.value))")
        XCTAssertNotNil(Double(app.textFields["Longitude"].value as? String ?? ""), "longitude was not filled")
        XCTAssertTrue(app.buttons["Submit"].exists, "the form is gone")
        shot("pick-on-map-filled")
    }

    /// The List button opens the records in view over the live map: the sheet, a count once the portal has answered, and
    /// the search box. (The fixture map is not downloaded, so this is the live portal query; rows are covered by unit tests.)
    func testTheListOfRecordsInViewOpensOverTheLiveMap() {
        launchAndSignIn()
        openMap()
        let list = element("map.list")
        XCTAssertTrue(waitFor(list, 10, "the map has no List button"))
        list.tap()
        XCTAssertTrue(waitFor(element("inview.sheet"), 15, "the list sheet did not open"))
        shot("list-open")
        let count = element("inview.count")
        XCTAssertTrue(waitFor(count, 30, "the list has no count"))
        let counted = NSPredicate(format: "label CONTAINS 'in view'")
        wait(for: [XCTNSPredicateExpectation(predicate: counted, object: count)], timeout: 30)
        XCTAssertTrue((count.label).contains("in view"), "the count never said how many are in view: \(count.label)")
        XCTAssertTrue(element("inview.search").exists, "the list has no search box")
        shot("list-counted")
        element("inview.close").tap()
        XCTAssertTrue(waitFor(element("capture.add"), 15, "the map did not come back after closing the list"))
    }

    /// Zoom on a listed record offers "Back to the previous view"; one tap uses it up, and it does not outlive the list
    /// when the sheet is swiped away instead of closed with the X.
    func testZoomInTheListOffersBackAndItDoesNotOutliveTheList() throws {
        launchAndSignIn()
        openMap()
        let list = element("map.list")
        XCTAssertTrue(waitFor(list, 10, "the map has no List button"))
        list.tap()
        XCTAssertTrue(waitFor(element("inview.sheet"), 15, "the list sheet did not open"))
        let row = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'inview.row.'")).firstMatch
        guard row.waitForExistence(timeout: 30) else { throw XCTSkip("The live fixture map has no records in view here; the logic is covered by unit tests.") }
        XCTAssertFalse(element("inview.back").exists, "Back is offered before any Zoom")
        row.tap()
        let zoom = element("inview.zoom")
        XCTAssertTrue(waitFor(zoom, 10, "a picked row has no Zoom"))
        zoom.tap()
        XCTAssertTrue(waitFor(element("inview.back"), 10, "Zoom did not offer Back to the previous view"))
        element("inview.back").tap()
        let gone = NSPredicate(format: "exists == false")
        wait(for: [XCTNSPredicateExpectation(predicate: gone, object: element("inview.back"))], timeout: 10)

        // Zoom again, swipe the sheet away, open the list again: Back must not still be there.
        let again = element("inview.zoom")
        if !again.exists { app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'inview.row.'")).firstMatch.tap() }
        XCTAssertTrue(waitFor(again, 10, "a picked row has no Zoom"))
        again.tap()
        XCTAssertTrue(waitFor(element("inview.back"), 10, "Zoom did not offer Back the second time"))
        for _ in 0..<2 where element("inview.sheet").exists { element("inview.sheet").swipeDown() }
        guard !element("inview.sheet").waitForExistence(timeout: 3) else { throw XCTSkip("The sheet did not swipe away in this run.") }
        list.tap()
        XCTAssertTrue(waitFor(element("inview.sheet"), 15, "the list did not open again"))
        XCTAssertFalse(element("inview.back").exists, "the reopened list still offers Back")
    }

    func testALayerSwitchedOffStaysOffAfterATripToTheOutbox() {
        launchAndSignIn()
        openMap()
        app.buttons["Layers"].tap()
        let lines = app.switches["layers.switch.Sample lines"]
        XCTAssertTrue(waitForSheet(lines, "the Layers sheet has no switch for Sample lines"), "the Layers sheet has no switch for Sample lines")
        XCTAssertEqual(lines.value as? String, "1", "Sample lines should start on")
        // Wait until the sheet has stopped moving and the row has a real frame, then tap the switch itself (the toggle
        // inside the row), so the tap lands on the knob and not on the row's label. A frame of zero height is a row that
        // is not laid out yet: two equal readings of it are not "stopped" (a tap there landed on the screen's top edge).
        var frame = lines.frame
        var settled = false
        for _ in 0..<30 {
            Thread.sleep(forTimeInterval: 0.3)
            let now = lines.frame
            if now == frame, now.height > 0, lines.isHittable { settled = true; break }
            frame = now
        }
        let before = lines.frame
        let knob = lines.switches.firstMatch
        let off = NSPredicate(format: "value == '0'")
        func tapKnob() {
            if knob.exists { knob.tap() } else {
                // The row's middle is its label; the knob is at the right end, a fixed distance from the edge.
                lines.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0.5)).withOffset(CGVector(dx: frame.width - 30, dy: 0)).tap()
            }
        }
        if !settled { note("Layer switch: the row had not settled before the tap (frame \(before))") }
        tapKnob()
        if XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: off, object: lines)], timeout: 5) != .completed {
            // A tap that did nothing is said in the run's notes, not hidden by trying again.
            note("Layer switch: the first tap did not turn Sample lines off, so it was tapped once more (inner switch found: \(knob.exists); frame before \(before), after \(lines.frame))")
            tapKnob()
            wait(for: [XCTNSPredicateExpectation(predicate: off, object: lines)], timeout: 5)
        }
        XCTAssertEqual(lines.value as? String, "0", "the switch did not turn off")
        shot("lines-off")
        app.buttons["OK"].tap()

        app.buttons["More"].tap()
        let outbox = app.buttons["Outbox"]
        XCTAssertTrue(waitForSheet(outbox, "the More menu has no Outbox"), "the More menu has no Outbox")
        outbox.tap()
        XCTAssertTrue(waitForSheet(app.staticTexts["Nothing waiting"], "the Outbox did not open"), "the Outbox did not open")
        shot("outbox")
        app.buttons["Back"].firstMatch.tap()

        XCTAssertTrue(waitForSheet(element("capture.add"), "did not return to the map"), "did not return to the map")
        app.buttons["Layers"].tap()
        let after = app.switches["layers.switch.Sample lines"]
        XCTAssertTrue(waitFor(after, 10))
        shot("lines-after-outbox")
        XCTAssertEqual(after.value as? String, "0", "Sample lines came back on after a trip to the Outbox")
    }

    func testAFeatureSubmittedWhileTheOutboxCannotSendWaitsThereAndGoesOutOnSync() {
        launchAndSignIn()
        openMap()
        // The portal refuses the first insert, so the record has to wait in the Outbox.
        FixtureHooks.call("fail", query: "path=/layers/points/features&status=503&times=1")
        startPointForm()
        let name = app.textFields.firstMatch
        if name.exists { enter("UI test point", into: name) }
        shot("form-filled")
        app.buttons["Submit"].tap()
        XCTAssertTrue(waitFor(element("capture.add"), 30), "the form did not close after Submit")
        shot("after-submit")

        app.buttons["More"].tap()
        app.buttons["Outbox"].tap()
        XCTAssertTrue(waitFor(app.staticTexts["Outbox"], 15))
        sleep(2)
        shot("outbox-waiting")
        XCTAssertFalse(app.staticTexts["Nothing waiting"].exists, "the refused record should be waiting in the Outbox")

        // Send it (Sync now when it is waiting, Retry when the refusal parked it). The first send can still be settling
        // when the Outbox opens (the button then reads "Sending..." and is off), and the portal's one refusal may land on
        // the press itself, leaving the record in its retry backoff. So keep pressing whichever button works until the
        // record is gone: a press only ever sends what is waiting, so more than one is harmless.
        let sync = button(startingWith: "Sync now")
        let retry = app.buttons["Retry"]
        let pressDeadline = Date().addingTimeInterval(75)
        var pressed = false
        while Date() < pressDeadline && !app.staticTexts["Nothing waiting"].exists {
            if sync.exists && sync.isEnabled { sync.tap(); pressed = true }
            else if retry.exists && retry.isEnabled { retry.tap(); pressed = true }
            sleep(2)
        }
        if !pressed { shot("outbox-never-ready") }
        XCTAssertTrue(waitFor(app.staticTexts["Nothing waiting"], 5), "the record never left the Outbox")
        shot("outbox-sent")
        // The record has left the Outbox, so the portal accepted it: wait for the log to say so rather than read it once.
        let acceptedBy = Date().addingTimeInterval(20)
        while FixtureHooks.featurePosts().accepted < 1 && Date() < acceptedBy { sleep(2) }
        XCTAssertGreaterThanOrEqual(FixtureHooks.featurePosts().accepted, 1, "the portal never accepted the record")
    }

    /// A draft whose collection is no longer on the phone cannot be opened: it says why and offers the download, and the
    /// draft stays. The state is made as a removal leaves it: the draft is saved on the live map, the app is closed, and
    /// the next launch (which keeps the saved data) drops the collection's copy but not the draft.
    func testADraftOfACollectionThatIsNotOnThePhoneSaysItNeedsTheDownload() {
        launchAndSignIn()
        openMap()
        startPointForm()
        let save = element("form.save_draft")
        for _ in 0..<8 where !save.isHittable { app.swipeUp() }
        XCTAssertTrue(waitFor(save, 10, "the form has no Save draft"))
        save.tap()
        sleep(2)
        let formBack = app.buttons["Back"].firstMatch
        XCTAssertTrue(waitFor(formBack, 10, "the form has no Back"))
        formBack.tap()
        XCTAssertTrue(waitFor(element("capture.add"), 20, "the map did not come back after the draft was saved"))
        // Close the app and open it again with the collection forgotten but the draft kept.
        app.terminate()
        app.launchEnvironment["GG_UITEST_KEEP_DATA"] = "1"
        app.launchEnvironment["GG_UITEST_FORGET_COLLECTIONS"] = "1"
        launchAndSignIn()
        let drafts = element("collections.drafts")
        XCTAssertTrue(waitFor(drafts, 30, "the Collections list does not offer the saved draft"))
        shot("removed-draft-list")
        drafts.tap()
        // Its layer is gone too, so the row names it "Feature".
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS 'Feature' AND NOT (label BEGINSWITH 'Discard')")).firstMatch
        XCTAssertTrue(waitFor(row, 20, "the drafts list has no row for the draft"))
        row.tap()
        let title = app.alerts.staticTexts["Download this collection to continue"]
        XCTAssertTrue(waitFor(title, 20, "the draft did not say it needs the collection downloaded"))
        shot("removed-draft-needs-download")
        // Not now: the dialog goes and the draft stays, so the collection's page still counts it.
        app.alerts.buttons["Cancel"].firstMatch.tap()
        let tile = element("collection.drafts")
        XCTAssertTrue(waitFor(tile, 15, "the collection page has no drafts tile"))
        let one = NSPredicate(format: "label == 'Drafts, 1'")
        wait(for: [XCTNSPredicateExpectation(predicate: one, object: tile)], timeout: 15)
        XCTAssertEqual(tile.label, "Drafts, 1", "the draft is gone after the dialog was dismissed")
    }

    /// A form-only collection that is not on the phone: the page's one button, New survey, fetches the form and opens it
    /// on that one tap, with no second button to find.
    func testNewSurveyOnACollectionNotOnThePhoneOpensTheFormInOneTap() {
        FixtureHooks.call("set", query: "formfirst=1")
        launchAndSignIn()
        let card = app.staticTexts["Fixture crew check-in"]
        XCTAssertTrue(waitFor(card, 30, "the form-only collection is not listed"))
        card.tap()
        let start = element("collection.start_online")
        XCTAssertTrue(waitFor(start, 20, "the collection page has no New survey button"))
        XCTAssertEqual(start.label, "New survey")
        shot("new-survey-before")
        start.tap()
        XCTAssertTrue(waitFor(app.buttons["Submit"], 30, "one tap on New survey did not open the form"))
        shot("new-survey-form")
    }
}
