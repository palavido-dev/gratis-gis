// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest

/// Store listing screenshots (App Store Connect) from the public demo portal rather than the fixture portal: the real
/// basemap, the "Park Amenities Condition Survey (example)" collection and its photos.
///
/// Runs only from the "Store screenshots" workflow, which sets `TEST_RUNNER_GG_STORE_SHOTS=1` and hands in the public
/// tester account from repository secrets (`TEST_RUNNER_GG_DEMO_USER` and `..._PASSWORD`). In every other run this is
/// skipped. It asserts nothing about the app: each shot is its own step, a step that cannot be reached is written to
/// `missed.txt` and the others still run, and the test fails at the end naming the missed steps, so the artifact has
/// every picture that could be taken.
///
/// Nothing is sent to the demo. The seam keeps writes from leaving the device (`BlockedWritesProtocol`), so the record
/// made for the Outbox picture waits there.
final class StoreScreenshotTests: FieldUITestCase {
    static let outDir = "/tmp/gratisgis-store-shots"
    // The demo collection that the public tester account can see, and that has map data and photos.
    static let title = "Park Amenities Condition Survey"
    private var missed: [String] = []

    override func setUpWithError() throws {
        let env = ProcessInfo.processInfo.environment
        try XCTSkipUnless(env["GG_STORE_SHOTS"] == "1", "Only for the Store screenshots workflow")
        try super.setUpWithError()
    }

    override func setUp() {
        super.setUp()
        try? FileManager.default.createDirectory(atPath: Self.outDir, withIntermediateDirectories: true)
        // The app only sees what the runner passes on explicitly.
        let env = ProcessInfo.processInfo.environment
        for key in ["GG_DEMO_USER", "GG_DEMO_PASSWORD"] { app.launchEnvironment[key] = env[key] }
        app.launchEnvironment["GG_DEMO_BLOCK_WRITES"] = "1"
    }

    /// The full screen as `<name>.png` in the store folder. The status bar is whatever the workflow set on the simulator.
    private func store(_ name: String) {
        settle()
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(Self.outDir)/\(name).png"))
    }

    /// Waits (up to 20 s) until no spinner is showing, so a loading glyph is not caught in the picture.
    private func settle() {
        let deadline = Date().addingTimeInterval(20)
        while app.activityIndicators.count > 0 && Date() < deadline { sleep(1) }
        if app.activityIndicators.count > 0 { note("a spinner was still showing after 20 s") }
        sleep(1)
    }

    private func step(_ name: String, _ body: () -> Bool) {
        if !body() {
            missed.append(name)
            dumpTree("stopped-\(name)")
            try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(Self.outDir)/zz-stopped-\(name).png"))
        }
    }

    func testStoreScreenshots() {
        var signedIn = false
        app.launch()
        step("sign-in") {
            let field = element("signin.portal_url")
            guard waitFor(field, 90) else { return false }
            enter("https://demo.gratisgis.org", into: field)
            let go = element("signin.button")
            if go.isHittable { go.tap() } else { app.typeText("\n") }
            // Signed in is the collections list showing any collection.
            signedIn = element("collections.item").waitForExistence(timeout: 120)
            return signedIn
        }
        guard signedIn else { finish(); return }
        let collection = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", Self.title)).firstMatch
        guard collection.waitForExistence(timeout: 60) else {
            missed.append("collection-not-listed (\(Self.title))")
            dumpTree("collection-not-listed")
            finish()
            return
        }

        step("collections") {
            // The list fills in as the portal answers: wait for several collections to show, so the first picture is not a list of one.
            let items = app.descendants(matching: .any).matching(identifier: "collections.item")
            let deadline = Date().addingTimeInterval(45)
            while items.count < 3 && Date() < deadline { sleep(2) }
            note("collections listed: \(items.count)")
            sleep(4)
            store("01-collections")
            return true
        }

        step("map") {
            collection.tap()
            guard waitFor(element("capture.add"), 120) else { return false }
            // Real tiles over the runner's network, drawn in software: give them time.
            sleep(20)
            store("02-map")
            return true
        }

        step("list") {
            let list = element("map.list")
            guard waitFor(list, 10) else { return false }
            // A pin's label can sit over the button on a big screen and make it "not hittable": tap its centre by
            // coordinate, which lands on the button either way, and try again if the sheet does not come up.
            var opened = false
            for _ in 1...3 {
                if list.isHittable { list.tap() } else { list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
                if element("inview.sheet").waitForExistence(timeout: 10) { opened = true; break }
            }
            guard opened else { dumpTree("list-never-opened"); return false }
            let count = element("inview.count")
            let counted = NSPredicate(format: "label CONTAINS 'in view'")
            wait(for: [XCTNSPredicateExpectation(predicate: counted, object: count)], timeout: 30)
            sleep(2)
            store("03-list")
            return true
        }

        var editQueued = false
        var formShot = false
        step("photos") {
            // Not every record has pictures: open records from the list until one shows a photo strip.
            let rows = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'inview.row.'"))
            guard waitFor(rows.firstMatch, 15) else { return false }
            let count = min(rows.count, 12)
            // What happened on each row, so a miss says whether Details was covered, the sheet never opened, or the photos were slow.
            var trail: [String] = []
            // A record with a hazard needs a photo to be saved, so an edit to it cannot queue: playgrounds (which have photos
            // and no hazard) go first, then the rest in list order.
            let isPlayground = (0..<count).map { rows.element(boundBy: $0).label.contains("Playground") }
            let order = (0..<count).sorted { a, b in isPlayground[a] != isPlayground[b] ? isPlayground[a] : a < b }
            var shotTaken = false
            for i in order {
                let row = rows.element(boundBy: i)
                // A record sheet left open by the row before would cover the list: close it, give the list a moment, look again.
                if !row.isHittable {
                    let open = app.buttons["Close"]
                    if open.exists && open.isHittable { open.tap() }
                    sleep(2)
                }
                guard row.exists, row.isHittable else { trail.append("\(i):row-not-hittable"); continue }
                row.tap()
                let details = element("inview.details")
                guard waitFor(details, 10) else { trail.append("\(i):no-details-button"); continue }
                let hittable = details.isHittable
                // A pin label can sit over the button: a coordinate tap lands on it either way.
                if hittable { details.tap() } else { details.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
                let opened = app.buttons["Close"].waitForExistence(timeout: 10)
                // The photo strip sits below the fold on a big screen's sheet, and a lazy list does not build it until it scrolls in.
                var photos = element("feature.photos").waitForExistence(timeout: 12)
                var nudges = 0
                // Swipe the sheet's own scroll view: a swipe on the app would pan the map behind it on a big screen.
                while !photos && nudges < 3 {
                    let sheet = app.scrollViews.firstMatch
                    if sheet.exists && sheet.isHittable { sheet.swipeUp() } else { app.swipeUp() }
                    nudges += 1
                    photos = element("feature.photos").waitForExistence(timeout: 8)
                }
                if photos {
                    if !shotTaken { sleep(4); store("05-photos"); shotTaken = true }
                    // The record's sheet is open: queue an edit to it here, for the Outbox picture. If it cannot queue
                    // (a required answer), leave the form and try another record with photos.
                    editQueued = tryQueueEdit(storeForm: !formShot)
                    formShot = true
                    if editQueued { return true }
                    trail.append("\(i):photos=yes,edit-queued=no")
                    let again = app.buttons["Close"]
                    if again.exists && again.isHittable { again.tap(); sleep(1) }
                    continue
                }
                trail.append("\(i):details-hittable=\(hittable),sheet-opened=\(opened),photos=no")
                // No photos on this one: close its sheet and try the next row.
                let close = app.buttons["Close"]
                if close.exists && close.isHittable { close.tap(); sleep(1) }
            }
            note("photos trail: " + trail.joined(separator: "; "))
            if shotTaken { missed.append("edit-not-queued: " + trail.joined(separator: "; ")); return true }
            missed.append("photos-trail: " + trail.joined(separator: "; "))
            dumpTree("no-record-with-photos (rows tried: \(count))")
            return false
        }

        step("outbox") {
            closeSheets()
            let more = app.buttons["More"]
            guard waitFor(more, 15) else { dumpTree("outbox-no-more-button"); return false }
            more.tap()
            let outbox = button(startingWith: "Outbox")
            guard waitFor(outbox, 15) else { dumpTree("outbox-no-outbox-item"); return false }
            outbox.tap()
            guard waitFor(app.staticTexts["Outbox"], 15) else { dumpTree("outbox-no-title"); return false }
            sleep(3)
            guard !app.staticTexts["Nothing waiting"].exists else { missed.append("outbox-empty (edit queued: \(editQueued))"); return true }
            store("06-outbox")
            return true
        }

        finish()
    }

    /// From a record's sheet: Edit, change the first text field, Submit. The seam refuses the write, so it waits in the
    /// Outbox. False when the sheet offers no Edit (the tester may not be allowed to edit that record) or no field.
    private func tryQueueEdit(storeForm: Bool = true) -> Bool {
        let edit = button(startingWith: "Edit")
        guard edit.waitForExistence(timeout: 10), edit.isHittable else { dumpTree("no-edit-button"); return false }
        edit.tap()
        let field = app.textViews.firstMatch.waitForExistence(timeout: 15) ? app.textViews.firstMatch : app.textFields.firstMatch
        guard field.waitForExistence(timeout: 10) else { dumpTree("no-edit-field"); leaveForm(); return false }
        // The form picture: Amenities is a related layer, so Add never offers it; the form comes from Edit, before anything is typed.
        sleep(2)
        if storeForm { store("04-form") }
        // A hazard asks for a photo, which this form does not have, so Submit would stop on it: answer No to the hazard
        // (the change is the edit), then type into whatever text field is left.
        let changedHazard = answerHazardNo()
        let text = app.textViews.firstMatch.exists ? app.textViews.firstMatch : app.textFields.firstMatch
        if text.exists { enter(" Checked", into: text) } else if !changedHazard { dumpTree("edit-nothing-to-change"); leaveForm(); return false }
        dismissKeyboard()
        // A required answer is missing (a hazard asks for a photo): Submit would not queue anything.
        if app.staticTexts["This field is required."].exists { dumpTree("edit-required-answer"); leaveForm(); return false }
        let save = app.buttons.matching(NSPredicate(format: "label IN {'Submit','Save'}")).firstMatch
        guard save.waitForExistence(timeout: 10) else { dumpTree("no-save-button"); leaveForm(); return false }
        // Submit sits at the foot of the form: scroll it into reach before tapping.
        var scrolls = 0
        while !save.isHittable && scrolls < 6 { app.swipeUp(); scrolls += 1 }
        save.tap()
        sleep(3)
        // Queued only when the form is gone (no Submit or Save) and it did not stop on a required answer; the record sheet's
        // own Close button stays in the tree under the form, so it says nothing.
        let stillOpen = app.buttons.matching(NSPredicate(format: "label IN {'Submit','Save'}")).firstMatch.exists
        if stillOpen || app.staticTexts["This field is required."].exists {
            dumpTree("edit-form-still-open"); leaveForm(); return false
        }
        return true
    }

    /// On a record that has a hazard, answer the hazard question No. True when it was changed.
    private func answerHazardNo() -> Bool {
        let asks = app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] 'hazard'"))
        guard asks.firstMatch.exists else { return false }
        dismissKeyboard()
        let no = app.buttons.matching(NSPredicate(format: "label == 'No'"))
        var scrolls = 0
        while no.count == 0 && scrolls < 4 { app.swipeUp(); scrolls += 1 }
        // The hazard question comes after the wheelchair one: the last No on the form is its.
        guard no.count > 0 else { dumpTree("edit-no-hazard-no-button"); return false }
        let last = no.element(boundBy: no.count - 1)
        var more = 0
        while !last.isHittable && more < 4 { app.swipeUp(); more += 1 }
        last.tap()
        sleep(1)
        return true
    }

    /// Put the keyboard away: a Done key if the keyboard has one, else a tap on the screen's top edge (a text view's Return adds a line).
    private func dismissKeyboard() {
        guard app.keyboards.count > 0 else { return }
        let done = app.keyboards.buttons["Done"]
        if done.exists && done.isHittable { done.tap() }
        else { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.04)).tap() }
        let gone = NSPredicate(format: "count == 0")
        _ = XCTWaiter().wait(for: [XCTNSPredicateExpectation(predicate: gone, object: app.keyboards)], timeout: 5)
        if app.keyboards.count > 0 { app.swipeDown() }
    }

    /// Leave a form without saving, whatever the Back or Cancel button is called, and answer a discard question.
    private func leaveForm() {
        dismissKeyboard()
        for label in ["Back", "Cancel", "Close"] {
            let b = app.buttons[label]
            if b.exists && b.isHittable { b.tap(); break }
        }
        for label in ["Discard", "Discard draft", "Delete", "Don't save"] {
            let b = app.buttons[label]
            if b.waitForExistence(timeout: 2) && b.isHittable { b.tap(); break }
        }
    }

    /// Close the record sheet and the list sheet, whichever is up, so the map's own buttons are reachable.
    private func closeSheets() {
        for _ in 1...3 {
            let close = app.buttons["Close"]
            if close.exists && close.isHittable { close.tap(); sleep(1); continue }
            let list = element("inview.close")
            if list.exists && list.isHittable { list.tap(); sleep(1); continue }
            break
        }
    }

    private func finish() {
        try? missed.joined(separator: "\n").write(toFile: "\(Self.outDir)/missed.txt", atomically: true, encoding: .utf8)
        XCTAssertTrue(missed.isEmpty, "Screenshots missed: \(missed.joined(separator: ", "))")
    }
}
