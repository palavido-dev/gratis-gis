// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest

/// What every simulator UI test needs: the app launched in its test mode (a clean state, a stand-in for the system
/// sign-in sheet, see `UITestSeam` in the app), the fixture portal's request log, and screenshots.
///
/// Screenshots are saved as PNG files in `/tmp/gratisgis-ui-shots` (the simulator shares the runner's disk) next to a
/// text dump of the screen's element tree, and also attached to the result bundle. CI uploads the folder. A test
/// takes a shot at each step, so a failed run still shows how far it got.
class FieldUITestCase: XCTestCase {
    static let portal = "https://localhost:8443"
    static let shotsDir = "/tmp/gratisgis-ui-shots"

    var app: XCUIApplication!
    private var shotCount = 0

    override func setUp() {
        super.setUp()
        continueAfterFailure = false
        try? FileManager.default.createDirectory(atPath: Self.shotsDir, withIntermediateDirectories: true)
        FixtureHooks.waitUntilReachable()
        FixtureHooks.call("reset")
        logMarker("test starts: \(name)")
        app = XCUIApplication()
        app.launchEnvironment["GG_UITEST"] = "1"
        app.launchArguments += ["-AppleLanguages", "(en)", "-AppleLocale", "en_US"]
        // The first Add asks to read the location. Answer yes whenever the system asks.
        addUIInterruptionMonitor(withDescription: "Location permission") { alert in
            for label in ["Allow While Using App", "Allow Once", "Allow"] {
                let button = alert.buttons[label]
                if button.exists { button.tap(); return true }
            }
            return false
        }
    }

    // MARK: finding things

    /// Any element with this accessibility identifier.
    func element(_ id: String) -> XCUIElement { app.descendants(matching: .any).matching(identifier: id).firstMatch }

    /// The sign-in screen keeps the address behind "Sign in to your portal" (a new install) or "Use a different portal" (someone who
    /// has signed in before). Open it when it is closed, then return the address field.
    func portalField() -> XCUIElement {
        let field = element("signin.portal_url")
        let deadline = Date().addingTimeInterval(90)
        while Date() < deadline && !field.exists {
            let start = element("signin.start"), other = element("signin.other")
            if start.exists { start.tap(); break }
            if other.exists { other.tap(); break }
            Thread.sleep(forTimeInterval: 0.5)
        }
        return field
    }

    /// The system's location question, answered at once if it is up. The interruption monitor only runs when a tap is
    /// blocked, and on a slow runner the alert can land between taps; answering it here removes that race.
    func dismissLocationAlert() {
        let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
        let alert = springboard.alerts.firstMatch
        guard alert.waitForExistence(timeout: 2) else { return }
        for label in ["Allow While Using App", "Allow Once", "Allow"] where alert.buttons[label].exists {
            alert.buttons[label].tap()
            return
        }
    }

    /// A button whose label starts with `prefix`.
    func button(startingWith prefix: String) -> XCUIElement {
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", prefix)).firstMatch
    }

    @discardableResult
    /// Tap a text field until it really has keyboard focus, then type. On a busy runner the first tap can land before the
    /// field takes focus, and typing then fails with "Neither element nor any descendant has keyboard focus".
    func enter(_ text: String, into field: XCUIElement) {
        for _ in 1...4 {
            field.tap()
            let deadline = Date().addingTimeInterval(3)
            while Date() < deadline {
                if (field.value(forKey: "hasKeyboardFocus") as? Bool) == true { field.typeText(text); return }
                Thread.sleep(forTimeInterval: 0.2)
            }
        }
        note("Focus never arrived on a text field; typing anyway.")
        field.typeText(text)
    }

    func waitFor(_ e: XCUIElement, _ seconds: TimeInterval = 20, _ message: String = "") -> Bool {
        let found = e.waitForExistence(timeout: seconds)
        if !found { dumpTree("missing") }
        return found
    }

    /// The one limit for a sheet, a menu or the map to open (they took more than 10 s on a loaded runner, #1799). Longer
    /// than that is a real fault. Optional looks (a button that may not be there) keep their own short waits.
    static let sheetWait: TimeInterval = 30

    /// How long signing in took in this run, so a wait that runs out says whether the runner was slow from the start.
    var signInSeconds: Int?

    /// Wait for a sheet, menu or the map to open, up to the shared limit. When it does not, the run's notes say how long
    /// sign-in took, which tells a slow runner from a screen that never opened.
    func waitForSheet(_ e: XCUIElement, _ message: String = "") -> Bool {
        let found = waitFor(e, Self.sheetWait)
        if !found {
            let signIn = signInSeconds.map { "sign-in took \($0) s" } ?? "no sign-in in this test"
            note("Not found after \(Int(Self.sheetWait)) s (\(signIn)): \(message)")
        }
        return found
    }

    // MARK: flows

    /// Launch fresh and sign in to the fixture portal through the real sign-in screen.
    ///
    /// Signing in sometimes stalls on a busy runner (#1799): the first request times out, or the sign-in sheet never
    /// hands back, and the list does not appear however long it is waited for (failures took 142 to 170 s, passes 46 to
    /// 108 s). A person would press the button again and, if that did nothing, close the app and open it again, so the
    /// test does the same: press once, press again, then relaunch once. Each retry is written to the run's notes so a
    /// green run still shows it. A sign-in that fails with a message of its own (anything but "timed out") still fails
    /// the test at once, because that is a real fault and not a stall.
    func launchAndSignIn() {
        let signInStarted = Date()
        defer { signInSeconds = Int(Date().timeIntervalSince(signInStarted)) }
        app.launch()
        let list = app.staticTexts["Fixture field survey"]
        if signInPress(waiting: 45) { shot("collections"); return }
        guard signInStalled() else { XCTFail("signing in did not reach the collections list"); return }
        note("Sign-in retried: the first sign-in press did not reach the list in 45 s and was pressed again")
        if signInPress(waiting: 60, enterPortal: false) { shot("collections"); return }
        guard signInStalled() else { XCTFail("signing in did not reach the collections list"); return }
        note("Sign-in relaunched: two presses did not reach the list, so the app was closed and opened again once")
        app.terminate()
        app.launch()
        let reached = signInPress(waiting: 90)
        if !reached { shot("sign-in-relaunch-failed") }
        XCTAssertTrue(reached || list.exists, "signing in did not reach the collections list")
        shot("collections")
    }

    /// Type the portal address (when asked to) and press Sign in, then wait for the fixture collection to list.
    private func signInPress(waiting seconds: TimeInterval, enterPortal: Bool = true) -> Bool {
        let list = app.staticTexts["Fixture field survey"]
        let go = element("signin.button")
        if enterPortal {
            let field = portalField()
            XCTAssertTrue(waitFor(field, 90), "the sign-in screen did not appear")
            shot("sign-in-screen")
            // After a relaunch the app has kept the address it was given, and typing again would add to it.
            // The field shows the address without its https://.
            let shown = field.value as? String
            if shown != Self.portal && shown != Self.portal.replacingOccurrences(of: "https://", with: "") {
                // Another address left there by an earlier step is cleared first, so the typing does not land on the end of it.
                if let old = shown, !old.isEmpty, old != "portal.example.org" {
                    // Tap near the right edge so the cursor lands at the end of the old address.
                    field.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.5)).tap()
                    field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count))
                }
                enter(Self.portal, into: field)
            }
        }
        if go.waitForExistence(timeout: 20) {
            if go.isHittable {
                go.tap()
            } else if app.keyboards.count > 0 {
                // The button is under the keyboard: Go submits the address. Without a keyboard typeText would fail
                // the test on the spot, ending it before the retry or the relaunch can run.
                app.typeText("\n")
            }
        }
        if list.waitForExistence(timeout: seconds) { return true }
        shot("sign-in-attempt")
        return false
    }

    /// True when the sign-in screen is still showing with no error of its own (or only the "timed out" or "No connection" one): a stall,
    /// which is pressed again, not a sign-in the portal refused.
    private func signInStalled() -> Bool {
        let timedOut = app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] 'timed out'")).firstMatch
        if timedOut.exists { return true }
        // The first connection to the fixture portal sometimes fails on a busy runner. The app shows its own
        // "error_no_connection" string ("No connection to the portal.") from AppModel.friendly(_:)
        // when the sign-in request fails with a URLError (cannot connect, connection lost); pressing again connects. Any other message is still a fault.
        // A connection that could not be made at all reads "We couldn't reach the portal" (signin_unreachable): the same stall.
        let noConnection = app.staticTexts.matching(
            NSPredicate(format: "label CONTAINS[c] 'No connection to the portal' OR label CONTAINS[c] 'reach the portal'")
        ).firstMatch
        if noConnection.exists { return true }
        // Any other message on the sign-in screen is the portal's or the app's own answer, a fault to report.
        return !element("signin.error").exists
    }

    /// From the collections list into the map of the fixture collection.
    func openMap() {
        app.staticTexts["Fixture field survey"].tap()
        // On a busy runner the app has sometimes stopped asking the portal after reading the collection and never drawn
        // the map (the portal log shows no tile or layer request for the rest of the wait). A person would close the app
        // and open it again, so the test does that once, and writes it to the run's notes so a green run still shows it.
        if !element("capture.add").waitForExistence(timeout: 40) {
            shot("map-did-not-open")
            logMarker("map did not open in 40 s, relaunching")
            note("Map opening retried: the map did not appear within 40 s of opening the collection, so the app was relaunched once")
            app.terminate()
            launchAndSignIn()
            app.staticTexts["Fixture field survey"].tap()
        }
        XCTAssertTrue(waitFor(element("capture.add"), 90), "the map screen with the Add button did not appear")
        // Let the first tiles arrive (a slow runner can take a while), then a moment to draw them.
        let deadline = Date().addingTimeInterval(45)
        while Date() < deadline, !FixtureHooks.requests().contains(where: { $0.path.contains("/layers/points/tile/") }) { sleep(1) }
        sleep(4)
        shot("map")
    }

    /// Add feature, pick the point layer, place it at the crosshair; ends on the form.
    func startPointForm() {
        element("capture.add").tap()
        let pick = button(startingWith: "Sample points")
        XCTAssertTrue(waitFor(pick, 15), "the layer picker did not list Sample points")
        // The picker slides up; a tap on a row that is still moving can land on nothing. Wait for it to be still.
        if !waitUntilStill(pick) { note("startPointForm: the layer picker was still moving after 10 s") }
        shot("picker")
        dismissLocationAlert()
        // The app shows the placing bar as soon as the row is chosen, with nothing to wait for, so if it does not show
        // within a few seconds the tap did not choose the row. Tap it once more (only while the picker is still up, so a
        // slow first tap is never doubled), and say so in the notes, so a run that needed it is not silently green.
        let crosshair = app.buttons["Crosshair"]
        for attempt in 1...2 {
            if pick.exists { pick.tap() }
            dismissLocationAlert()
            if crosshair.waitForExistence(timeout: attempt == 1 ? 8 : 15) { break }
            if attempt == 1 { note("startPointForm: the layer row was tapped but the placing bar did not appear within 8 s (picker still up: \(pick.exists)); tapping it once more") }
        }
        XCTAssertTrue(crosshair.exists, "the placing bar did not appear after the layer row was tapped (twice if the picker stayed up)")
        shot("placing")
        crosshair.tap()
        XCTAssertTrue(waitFor(app.buttons["Submit"], 30), "the form did not open after placing")
        shot("form")
    }

    // MARK: evidence

    /// A line in `app.log`, between the app's own lines, so the log says which test each stretch belongs to.
    static func stamp(_ date: Date) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: date)
    }

    /// When the app's log first says `needle` after `since`, in seconds after `since`; nil if it does not within `timeout`.
    func secondsUntilAppLogs(_ needle: String, since: Date, timeout: TimeInterval) -> TimeInterval? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let deadline = Date().addingTimeInterval(timeout)
        repeat {
            if let text = try? String(contentsOfFile: "\(Self.shotsDir)/app.log", encoding: .utf8) {
                for line in text.split(separator: "\n") where line.contains(needle) {
                    guard let space = line.firstIndex(of: " "), let at = f.date(from: String(line[..<space])), at >= since else { continue }
                    return at.timeIntervalSince(since)
                }
            }
            Thread.sleep(forTimeInterval: 0.1)
        } while Date() < deadline
        return nil
    }

    func logMarker(_ text: String) {
        let url = URL(fileURLWithPath: "\(Self.shotsDir)/app.log")
        let line = "\(Self.stamp(Date())) ==== \(text)\n"
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile(); handle.write(Data(line.utf8)); try? handle.close()
        } else {
            try? line.write(to: url, atomically: true, encoding: .utf8)
        }
    }

    /// Waits until the element's frame has not changed for `still` seconds. The element is checked again every 0.1 s; a frame
    /// that keeps changing (a form coasting or bouncing back after a swipe) never passes. Returns whether it stopped.
    func waitUntilStill(_ e: XCUIElement, still: TimeInterval = 0.75, timeout: TimeInterval = 10) -> Bool {
        var last = e.frame
        var since = Date()
        let end = Date().addingTimeInterval(timeout)
        while Date() < end {
            Thread.sleep(forTimeInterval: 0.1)
            let now = e.frame
            if now != last { last = now; since = Date() }
            if now.height > 0, Date().timeIntervalSince(since) >= still { return true }
        }
        return false
    }

    /// A line for `result.txt` (the CI summary appends `notes.txt`), for things a green run should still show.
    func note(_ line: String) {
        let url = URL(fileURLWithPath: "\(Self.shotsDir)/notes.txt")
        let text = "\(String(describing: type(of: self))): \(line)\n"
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile(); handle.write(Data(text.utf8)); try? handle.close()
        } else {
            try? text.write(to: url, atomically: true, encoding: .utf8)
        }
    }

    /// Save the screen as `NN-<name>.png` plus a text dump of the element tree beside it, and attach it to the result.
    func shot(_ name: String) {
        shotCount += 1
        // The name ends up in an uploaded file's path: keep to letters, digits and dashes (a colon or a parenthesis stops the artifact upload).
        let safe = String(name.map { $0.isLetter || $0.isNumber ? $0 : "-" })
        let stem = String(format: "%02d-%@-%@", shotCount, String(describing: type(of: self)), safe)
        let screenshot = XCUIScreen.main.screenshot()
        try? screenshot.pngRepresentation.write(to: URL(fileURLWithPath: "\(Self.shotsDir)/\(stem).png"))
        try? app.debugDescription.write(toFile: "\(Self.shotsDir)/\(stem).txt", atomically: true, encoding: .utf8)
        let attachment = XCTAttachment(screenshot: screenshot)
        attachment.name = stem
        attachment.lifetime = .keepAlways
        add(attachment)
    }

    func dumpTree(_ name: String) {
        shotCount += 1
        // The name ends up in an uploaded file's path: keep to letters, digits and dashes (a colon or a parenthesis stops the artifact upload).
        let safe = String(name.map { $0.isLetter || $0.isNumber ? $0 : "-" })
        let stem = String(format: "%02d-%@-%@", shotCount, String(describing: type(of: self)), safe)
        try? app.debugDescription.write(toFile: "\(Self.shotsDir)/\(stem).txt", atomically: true, encoding: .utf8)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(Self.shotsDir)/\(stem).png"))
    }

    override func tearDown() {
        // Whatever state the test ended in, keep one last picture of it.
        if app != nil, app.state == .runningForeground { shot("end") }
        if let run = testRun, run.totalFailureCount > 0 { saveFailure() }
        super.tearDown()
    }

    /// For a test that failed: the screen, its element tree and this test's part of the app log, saved under the test's own
    /// name (the numbered shots above are overwritten by the next test that has the same step names), and the end of that app
    /// log in the notes, which the CI summary prints.
    private func saveFailure() {
        let method = name.split(separator: " ").last.map { String($0).trimmingCharacters(in: CharacterSet(charactersIn: "]")) } ?? "test"
        let safe = String(method.map { $0.isLetter || $0.isNumber ? $0 : "-" })
        if app != nil, app.state == .runningForeground {
            try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(Self.shotsDir)/FAILED-\(safe).png"))
            try? app.debugDescription.write(toFile: "\(Self.shotsDir)/FAILED-\(safe)-tree.txt", atomically: true, encoding: .utf8)
        }
        guard let log = try? String(contentsOfFile: "\(Self.shotsDir)/app.log", encoding: .utf8) else { return }
        let lines = log.components(separatedBy: "\n")
        let marker = "test starts: \(name)"
        let from = lines.lastIndex(where: { $0.contains(marker) }) ?? max(0, lines.count - 150)
        let mine = Array(lines[from...].suffix(150))
        try? mine.joined(separator: "\n").write(toFile: "\(Self.shotsDir)/FAILED-\(safe)-app.log", atomically: true, encoding: .utf8)
        note("FAILED \(method): its app log is in FAILED-\(safe)-app.log; the last 25 of \(mine.count) lines:\n" + mine.suffix(25).joined(separator: "\n"))
    }
}

/// Talks to the fixture portal's test hooks (`ci/fixture-portal.mjs`) from the test runner.
enum FixtureHooks {
    struct Request: Decodable { let method: String; let path: String; let status: Int; let body: String? }

    private final class TrustLocalhost: NSObject, URLSessionDelegate {
        func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
            if challenge.protectionSpace.host == "localhost", let trust = challenge.protectionSpace.serverTrust {
                completionHandler(.useCredential, URLCredential(trust: trust))
            } else {
                completionHandler(.performDefaultHandling, nil)
            }
        }
    }

    /// A new session for every try, closed after it. Before, all tries (and every test) shared one session, and one dead
    /// kept-alive connection left over from an earlier test could swallow four tries in a row (#2231: nothing reached the
    /// portal for 70 s, then the next test's call connected in 143 ms). A fresh session cannot reuse such a connection.
    private static func makeSession(requestTimeout: TimeInterval) -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpShouldUsePipelining = false
        configuration.httpMaximumConnectionsPerHost = 1
        configuration.timeoutIntervalForRequest = requestTimeout
        return URLSession(configuration: configuration, delegate: TrustLocalhost(), delegateQueue: nil)
    }

    /// The result of one try, written by the response (on a delegate queue) and read by the caller after the wait.
    private final class Outcome: @unchecked Sendable {
        private let lock = NSLock()
        private var closed = false
        private(set) var data: Data?
        private(set) var status: Int?
        private(set) var error: String?
        /// Records the answer unless the caller already gave up on this try, so a late answer cannot be taken for the next one.
        func finish(data: Data?, status: Int?, error: String?) -> Bool {
            lock.lock(); defer { lock.unlock() }
            if closed { return false }
            closed = true
            self.data = data; self.status = status; self.error = error
            return true
        }
        func abandon(_ reason: String) -> Bool {
            lock.lock(); defer { lock.unlock() }
            if closed { return false }
            closed = true
            error = reason
            return true
        }
    }

    /// One try at a hook: the body, the HTTP status, and the error when there was none, with how long it took.
    /// `callID` is the same on every try of one call: the fixture portal applies a call it has seen only once.
    private static func attempt(_ hook: String, query: String, post: Bool, callID: String, requestTimeout: TimeInterval = FixtureHooks.tryTimeout) -> (data: Data?, status: Int?, error: String?, seconds: Double) {
        let full = (query.isEmpty ? "" : query + "&") + "callid=\(callID)"
        guard let url = URL(string: "\(FieldUITestCase.portal)/__fixture/\(hook)?\(full)") else {
            return (nil, nil, "the hook address is not valid", 0)
        }
        var request = URLRequest(url: url, timeoutInterval: requestTimeout)
        request.httpMethod = post ? "POST" : "GET"
        let session = makeSession(requestTimeout: requestTimeout)
        defer { session.invalidateAndCancel() }
        let started = Date()
        let done = DispatchSemaphore(value: 0)
        let outcome = Outcome()
        let task = session.dataTask(with: request) { data, response, error in
            _ = outcome.finish(
                data: data,
                status: (response as? HTTPURLResponse)?.statusCode,
                error: error.map { "\($0.localizedDescription) (\(($0 as NSError).code))" }
            )
            done.signal()
        }
        task.resume()
        if done.wait(timeout: .now() + requestTimeout + 3) == .timedOut {
            // Give up on this try for good, so it cannot arrive after the next one has been sent.
            if outcome.abandon("no answer in time") { task.cancel() }
        }
        return (outcome.data, outcome.status, outcome.error, Date().timeIntervalSince(started))
    }

    /// Remembers that the portal has answered this test process once.
    private final class Readiness: @unchecked Sendable {
        private let lock = NSLock()
        private var answered = false
        private var failure: String?
        var isAnswered: Bool { lock.lock(); defer { lock.unlock() }; return answered }
        /// The message of a wait that ran out, so every later test fails at once with it instead of waiting again.
        var failedWith: String? { lock.lock(); defer { lock.unlock() }; return failure }
        func markAnswered() { lock.lock(); answered = true; lock.unlock() }
        func markFailed(_ message: String) { lock.lock(); failure = message; lock.unlock() }
    }
    private static let readiness = Readiness()

    /// The first request from a fresh simulator to the fixture portal can be very slow (the first TLS handshake after the
    /// runner starts; the portal log shows it serving while the handshakes reset, and later ones work). The four short
    /// tries of `call` ran out inside that stretch and failed the first test (#2231 and #2220: "did not answer reset after
    /// 4 tries: timed out"). So before the first test of the run, ask with a harmless read until the portal answers,
    /// taking as long as it needs up to `seconds`. Only a portal that never answers in that time fails, and says so.
    /// Later tests skip this: the portal has answered once, and `call` keeps its own retries. When the wait ran out, the
    /// later tests fail at once with the same message, so a dead portal does not cost a full wait per test.
    static func waitUntilReachable(seconds: TimeInterval = 120, file: StaticString = #filePath, line: UInt = #line) {
        if readiness.isAnswered { return }
        if let failed = readiness.failedWith { XCTFail(failed, file: file, line: line); return }
        let started = Date()
        var tries = 0
        var last = "no try was made"
        let probeID = UUID().uuidString
        while Date().timeIntervalSince(started) < seconds {
            tries += 1
            let result = attempt("requests", query: "", post: false, callID: probeID)
            if let status = result.status, (200..<300).contains(status) {
                readiness.markAnswered()
                logLine("fixture portal reachable from the test runner after \(tries) tr\(tries == 1 ? "y" : "ies"), \(Int(Date().timeIntervalSince(started))) s")
                return
            }
            last = result.error ?? "HTTP \(result.status ?? 0)"
            logLine("fixture portal not reachable yet (try \(tries), \(Int(Date().timeIntervalSince(started))) s in): \(last)")
            Thread.sleep(forTimeInterval: 2)
        }
        let message = "the fixture portal did not answer from the test runner in \(Int(seconds)) s (\(tries) tries): \(last)"
        readiness.markFailed(message)
        XCTFail(message, file: file, line: line)
    }

    /// Calls a hook, and again when the fixture portal does not answer (a busy runner can drop a TLS handshake or a
    /// reused connection). If every try fails the test fails right here with the real reason. Before, a failed
    /// setup call was ignored and the test failed minutes later with a message about the screen, such as "signing in
    /// did not reach the collections list" (#1419, #1628, #1799).
    /// One try waits this long for the portal (a connection that has stalled is dropped and the next try opens a new one).
    static let tryTimeout: TimeInterval = 8
    /// A call keeps trying for this long before the test fails. A stall of the simulator's connection to the portal lasted a
    /// minute or so and then cleared (#2231, #2238: four 17 s tries over the same stall failed the test before it began).
    /// Well under the 480 s a test may use.
    static let callPatience: TimeInterval = 150

    @discardableResult
    static func call(_ hook: String, query: String = "", post: Bool = true, file: StaticString = #filePath, line: UInt = #line) -> Data? {
        var last = "no try was made"
        let callID = UUID().uuidString
        let started = Date()
        var tryNumber = 0
        repeat {
            tryNumber += 1
            let result = attempt(hook, query: query, post: post, callID: callID)
            if let status = result.status, (200..<300).contains(status) {
                if tryNumber > 1 || result.seconds > 3 {
                    let note = "fixture hook \(hook): answered on try \(tryNumber) after \(Int(Date().timeIntervalSince(started))) s"
                    NSLog("GratisFieldUITests: %@", note)
                    logLine(note)
                }
                return result.data
            }
            // A 4xx (a mistyped hook name, a bad query) is the test's own mistake: trying again would only repeat it.
            if let status = result.status, (400..<500).contains(status) {
                logLine("fixture hook \(hook): refused with HTTP \(status), not tried again")
                XCTFail("the fixture portal refused \(hook) with HTTP \(status)", file: file, line: line)
                return nil
            }
            last = result.error ?? "HTTP \(result.status ?? 0)"
            logLine("fixture hook \(hook): try \(tryNumber) failed after \(String(format: "%.1f", result.seconds)) s: \(last)")
            // A fast refusal (the connection was reset at once) is not hammered: the pause grows to 5 s.
            Thread.sleep(forTimeInterval: min(Double(tryNumber), 5))
        } while Date().timeIntervalSince(started) < callPatience
        XCTFail("the fixture portal did not answer \(hook) in \(Int(callPatience)) s (\(tryNumber) tries, each on a new connection): \(last)", file: file, line: line)
        return nil
    }

    /// A line in the run's log (`app.log`, uploaded by CI) so a slow or failed hook call shows next to the test.
    private static func logLine(_ text: String) {
        let url = URL(fileURLWithPath: "\(FieldUITestCase.shotsDir)/app.log")
        let line = "\(FieldUITestCase.stamp(Date())) ==== \(text)\n"
        try? FileManager.default.createDirectory(atPath: FieldUITestCase.shotsDir, withIntermediateDirectories: true)
        if let handle = try? FileHandle(forWritingTo: url) {
            handle.seekToEndOfFile()
            handle.write(Data(line.utf8))
            try? handle.close()
        } else {
            try? line.write(to: url, atomically: true, encoding: .utf8)
        }
    }

    /// Every portal request since the last reset. The call is retried (see `call`); a body that does not read as a
    /// list is read again, and then fails the test: an empty list from a failed read would look like "the app sent
    /// nothing".
    static func requests(file: StaticString = #filePath, line: UInt = #line) -> [Request] {
        for attempt in 1...4 {
            // A call that never got an answer has already failed the test, with its reason; asking again would only repeat the wait.
            guard let data = call("requests", post: false, file: file, line: line) else { return [] }
            if let list = try? JSONDecoder().decode([Request].self, from: data) { return list }
            if attempt < 4 { Thread.sleep(forTimeInterval: Double(attempt)) }
        }
        XCTFail("the fixture portal's request log could not be read", file: file, line: line)
        return []
    }

    /// How many times the app posted new features, and how many of those the portal accepted.
    static func featurePosts() -> (all: Int, accepted: Int) {
        let posts = requests().filter { $0.method == "POST" && $0.path.hasSuffix("/features") }
        return (posts.count, posts.filter { (200..<300).contains($0.status) }.count)
    }
}
