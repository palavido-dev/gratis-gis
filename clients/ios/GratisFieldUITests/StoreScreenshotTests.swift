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

        step("photos") {
            // Tapping a row selects it and shows its actions; Details opens the record's sheet.
            let row = app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH 'inview.row.'")).firstMatch
            guard waitFor(row, 15) else { return false }
            row.tap()
            let details = element("inview.details")
            guard waitFor(details, 15) else { return false }
            details.tap()
            guard waitFor(element("feature.photos"), 40) else { return false }
            sleep(4)
            store("05-photos")
            return true
        }

        step("form") {
            // Back to the map: close whatever sheet is up, then Add.
            closeSheets()
            guard waitFor(element("capture.add"), 20) else { return false }
            element("capture.add").tap()
            // The first layer in the picker that places a point.
            let picker = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH 'capture.template.' AND NOT identifier IN {'capture.template.cancel','capture.template.filter','capture.template.none'}")).firstMatch
            guard waitFor(picker, 20) else { return false }
            dismissLocationAlert()
            picker.tap()
            dismissLocationAlert()
            let crosshair = app.buttons["Crosshair"]
            guard waitFor(crosshair, 20) else { return false }
            crosshair.tap()
            guard waitFor(app.buttons["Submit"], 30) else { return false }
            sleep(2)
            store("04-form")
            let name = app.textFields.firstMatch
            if name.exists { enter("Store screenshot", into: name) }
            // Submit: the seam refuses the write, so the record waits in the Outbox instead of reaching the demo.
            app.buttons["Submit"].tap()
            return waitFor(element("capture.add"), 40)
        }

        step("outbox") {
            closeSheets()
            let more = app.buttons["More"]
            guard waitFor(more, 15) else { return false }
            more.tap()
            // The row may carry a count after its name ("Outbox, 1 waiting"), so match the start of the label.
            let outbox = button(startingWith: "Outbox")
            guard waitFor(outbox, 15) else { return false }
            outbox.tap()
            guard waitFor(app.staticTexts["Outbox"], 15) else { return false }
            sleep(3)
            guard !app.staticTexts["Nothing waiting"].exists else { return false }
            store("06-outbox")
            return true
        }

        finish()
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
