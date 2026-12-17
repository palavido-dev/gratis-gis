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
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(Self.outDir)/\(name).png"))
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
            guard waitFor(list, 10), list.isHittable else { return false }
            list.tap()
            guard waitFor(element("inview.sheet"), 20) else { return false }
            let count = element("inview.count")
            let counted = NSPredicate(format: "label CONTAINS 'in view'")
            wait(for: [XCTNSPredicateExpectation(predicate: counted, object: count)], timeout: 30)
            sleep(2)
            store("03-list")
            return true
        }

        var editQueued = false
        step("photos") {
            // Not every record has pictures: open records from the list until one shows a photo strip.
            let rows = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'inview.row.'"))
            guard waitFor(rows.firstMatch, 15) else { return false }
            let count = min(rows.count, 12)
            for i in 0..<count {
                let row = rows.element(boundBy: i)
                guard row.exists, row.isHittable else { continue }
                row.tap()
                let details = element("inview.details")
                guard waitFor(details, 10) else { continue }
                details.tap()
                if element("feature.photos").waitForExistence(timeout: 12) {
                    sleep(4)
                    store("05-photos")
                    // The record's sheet is open: queue an edit to it here, for the Outbox picture.
                    editQueued = tryQueueEdit()
                    return true
                }
                // No photos on this one: close its sheet and try the next row.
                let close = app.buttons["Close"]
                if close.exists && close.isHittable { close.tap(); sleep(1) }
            }
            return false
        }

        step("form") {
            // Back to the map: close whatever sheet is up, then Add.
            closeSheets()
            guard waitFor(element("capture.add"), 20) else { return false }
            // The Add tap can land while the map is still settling: press it again until the picker is up.
            for _ in 1...3 {
                element("capture.add").tap()
                if element("capture.template.cancel").waitForExistence(timeout: 8) { break }
            }
            // The picker lists every layer's templates, and its rows are drawn as they scroll into view. The Amenities layer
            // is the point layer (the others are polygons and a table), so the crosshair places a point: scroll to its rows.
            guard waitFor(element("capture.template.cancel"), 20) else { return false }
            let amenity = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'capture.template.amenities'")).firstMatch
            var swipes = 0
            while !amenity.exists && swipes < 8 { app.swipeUp(); swipes += 1 }
            guard amenity.exists else {
                note("The template picker never showed an Amenities row")
                // Leave the picker so the later steps start from the map.
                if element("capture.template.cancel").exists { element("capture.template.cancel").tap() }
                return false
            }
            dismissLocationAlert()
            amenity.tap()
            dismissLocationAlert()
            let crosshair = app.buttons["Crosshair"]
            guard waitFor(crosshair, 20) else { return false }
            crosshair.tap()
            guard waitFor(app.buttons["Submit"], 30) else { return false }
            sleep(2)
            store("04-form")
            // Nothing is submitted from the blank form (it has required questions): leave it.
            leaveForm()
            return waitFor(element("capture.add"), 30)
        }

        step("outbox") {
            closeSheets()
            let more = app.buttons["More"]
            guard waitFor(more, 15) else { return false }
            more.tap()
            let outbox = button(startingWith: "Outbox")
            guard waitFor(outbox, 15) else { return false }
            outbox.tap()
            guard waitFor(app.staticTexts["Outbox"], 15) else { return false }
            sleep(3)
            guard !app.staticTexts["Nothing waiting"].exists else { missed.append("outbox-empty (edit queued: \(editQueued))"); return true }
            store("06-outbox")
            return true
        }

        finish()
    }

    /// From a record's sheet: Edit, change the first text field, Submit. The seam refuses the write, so it waits in the
    /// Outbox. False when the sheet offers no Edit (the tester may not be allowed to edit that record) or no field.
    private func tryQueueEdit() -> Bool {
        let edit = button(startingWith: "Edit")
        guard edit.waitForExistence(timeout: 10), edit.isHittable else { dumpTree("no-edit-button"); return false }
        edit.tap()
        let field = app.textViews.firstMatch.waitForExistence(timeout: 15) ? app.textViews.firstMatch : app.textFields.firstMatch
        guard field.waitForExistence(timeout: 10) else { dumpTree("no-edit-field"); leaveForm(); return false }
        enter(" Checked", into: field)
        dismissKeyboard()
        let save = app.buttons.matching(NSPredicate(format: "label IN {'Submit','Save'}")).firstMatch
        guard save.waitForExistence(timeout: 10) else { dumpTree("no-save-button"); leaveForm(); return false }
        // Submit sits at the foot of the form: scroll it into reach before tapping.
        var scrolls = 0
        while !save.isHittable && scrolls < 6 { app.swipeUp(); scrolls += 1 }
        save.tap()
        sleep(3)
        if !app.buttons["Edit"].exists && !element("feature.photos").exists && !app.buttons["Close"].exists {
            dumpTree("edit-form-still-open"); leaveForm(); return false
        }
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
