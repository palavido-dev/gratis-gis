// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import XCTest
@testable import GratisField

@MainActor
private final class Source: FixSource {
    var permission: LocationPermission = .granted
    private let subject = CurrentValueSubject<GpsFix?, Never>(nil)
    /// The fix is read as taken just now: the app refuses a fix older than ten seconds, and a slow test machine must not
    /// turn these tests into ones about a stale fix.
    private static func fresh(_ f: GpsFix?) -> GpsFix? {
        guard var f else { return nil }
        f.elapsedMs = GpsFix.nowElapsedMs()
        return f
    }
    var fix: GpsFix? { Self.fresh(subject.value) }
    var fixes: AnyPublisher<GpsFix?, Never> { subject.map { Self.fresh($0) }.eraseToAnyPublisher() }
    func send(_ f: GpsFix?) { subject.send(f) }
}

private struct Rules: GpsRuling {
    func judge(accuracyM: Double?, collectionM: Double?, userM: Double?) async throws -> FixVerdict { .noRequirement }
    func stampGps(fields: JSONValue, properties: JSONObject, geometry: JSONValue?, fix: GpsFix?, requiredAccuracyM: Double?) async throws -> JSONObject { properties }
}

private struct Geometry: GeometryChecking {
    func validate(_ geometry: JSONValue, kind: GeometryKind) async throws -> [GeometryProblem] { [] }
}

/// The map's hands-free session, with the microphone left out: transcripts in, points out.
@MainActor
final class HandsFreeTests: XCTestCase {
    private var savedPreflight: (() -> VoiceProblem?)?

    /// What the test machine has installed (a speech pack, permissions) must not decide these tests.
    override func setUp() {
        super.setUp()
        savedPreflight = VoiceProblem.preflight
        VoiceProblem.preflight = { nil }
    }

    override func tearDown() {
        if let savedPreflight { VoiceProblem.preflight = savedPreflight }
        super.tearDown()
    }

    private let layer = CaptureTemplate(dataLayerId: "d", layerKey: "pts", label: "Points", kind: .point)

    private func makeSession(withFix: Bool = true) async -> (HandsFreeState, CaptureModel, Source, Box) {
        let box = Box()
        let source = Source()
        if withFix { source.send(GpsFix(lat: 33.5, lon: -117.2, accuracyM: 3, fixAtMs: 1, elapsedMs: GpsFix.nowElapsedMs())) }
        let capture = CaptureModel(source: source, rules: Rules(), geometry: Geometry(), onPlaced: { box.placed.append($0) })
        capture.setTemplates([layer])
        let hands = HandsFreeState(listens: false)
        hands.bind(capture)
        hands.begin(layer)
        alive.append(capture)
        alive.append(source)
        sessions.append(hands)
        return (hands, capture, source, box)
    }

    /// The session holds the capture model weakly, so the test keeps it (and the fix source) alive.
    private var alive: [AnyObject] = []

    /// Every session a test starts is ended when the test ends, so its spoken feedback cannot run into the next test.
    private var sessions: [HandsFreeState] = []

    override func tearDown() async throws {
        for hands in sessions { await MainActor.run { hands.end() } }
        sessions = []
        try await super.tearDown()
    }

    final class Box { var placed: [PlacedFeature] = [] }

    private func heard(_ text: String) -> Heard { Heard(alternatives: [text], confidences: []) }

    private func wait(_ seconds: Double) async { try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000)) }

    /// Wait for the condition itself, with a generous limit, so a slow runner does not fail a test that would pass.
    @discardableResult
    private func eventually(seconds: Double = 30, _ condition: () -> Bool) async -> Bool {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end {
            if condition() { return true }
            await wait(0.05)
        }
        return condition()
    }

    // MARK: starting never ends in silence

    /// Points saved by voice and by the Submit button are counted the same way, where the form closes; a form closed
    /// without saving counts nothing, and a session that is off counts nothing.
    func testPointsSavedByVoiceAndByButtonAreCountedTogether() async {
        let (hands, _, _, _) = await makeSession()
        hands.formClosed(submitted: true)
        XCTAssertEqual(hands.mic.savedNotice, 1)
        hands.formClosed(submitted: false)
        XCTAssertEqual(hands.mic.savedNotice, 1, "a discarded form was counted")
        hands.formClosed(submitted: true)
        XCTAssertEqual(hands.mic.savedNotice, 2)
        hands.formClosed(submitted: true, isEdit: true)
        XCTAssertEqual(hands.mic.savedNotice, 2, "an edit of an existing record was counted as a new point")
        hands.end()
        hands.formClosed(submitted: true)
        XCTAssertNil(hands.mic.savedNotice, "counted with no session on")
    }

    func testAskingWithNoPointLayerSaysSo() async {
        let (hands, capture, _, _) = await makeSession()
        hands.end()
        hands.request(points: [], capture: capture)
        XCTAssertFalse(hands.on)
        XCTAssertEqual(hands.problem, .noPointLayer)
    }

    func testARefusedPermissionIsSaidBeforeAnythingStarts() async {
        let (hands, capture, _, _) = await makeSession()
        hands.end()
        let saved = VoiceProblem.preflight
        defer { VoiceProblem.preflight = saved }
        VoiceProblem.preflight = { .noPermission }
        hands.request(points: [layer], capture: capture)
        XCTAssertFalse(hands.on, "no session without the permission")
        XCTAssertEqual(hands.problem, .noPermission)
        XCTAssertTrue(VoiceProblem.noPermission.opensSettings)
    }

    func testARestartedSessionDoesNotShowTheLastOnesStop() async {
        let (hands, capture, _, _) = await makeSession()
        hands.micStopped(.unavailable)
        XCTAssertEqual(hands.problem, .unavailable, "the stop is waiting to be said")
        hands.request(points: [layer], capture: capture)
        XCTAssertNil(hands.problem, "a new session starts clean")
        XCTAssertTrue(hands.on)
        hands.micStopped(.noLanguagePack)
        hands.begin(layer)
        XCTAssertNil(hands.problem)
        XCTAssertNil(hands.mic.stopped)
    }

    func testSpeechGoingUnavailableMidSessionEndsItWithTheScreenOffToo() async {
        let (hands, _, _, _) = await makeSession()
        hands.mic.appVisible = false
        hands.micStopped(.unavailable)
        XCTAssertFalse(hands.on, "the session cannot go on without a recognizer")
        XCTAssertEqual(hands.problem, .unavailable)
        XCTAssertEqual(hands.mic.stopped, .unavailable, "any open form shows it, voiceable or not")
    }

    // MARK: whichever comes first, the stop or the form, the person is told

    func testAStopBeforeAnyFormIsHeldForTheMapAndTheNextForm() async {
        let (hands, _, _, _) = await makeSession()
        hands.micStopped(.unavailable)
        XCTAssertEqual(hands.problem, .unavailable, "the map says it")
        XCTAssertEqual(hands.stoppedNotice, .unavailable, "a form that opens next shows it too")
        XCTAssertFalse(hands.covered)
    }

    func testAStopWhileAFormIsBeingBuiltWaitsForTheFormAndIsStillSaid() async {
        let (hands, _, _, _) = await makeSession()
        hands.covered = true
        hands.formsBuilding = 1
        hands.micStopped(.noLanguagePack)
        XCTAssertEqual(hands.problem, .noLanguagePack, "kept, not cleared, while the form covers the map")
        XCTAssertEqual(hands.stoppedNotice, .noLanguagePack, "the form shows it as soon as it is up")
        let tick = hands.coverTick
        hands.coverDismissed(stillCovered: false)
        XCTAssertEqual(hands.coverTick, tick + 1, "the map is told the cover is gone, so it shows the alert")
        XCTAssertEqual(hands.problem, .noLanguagePack, "the alert still has its message")
        XCTAssertNil(hands.stoppedNotice, "the form's own line has done its job")
        XCTAssertFalse(hands.covered)
    }

    func testAFormNeverGetsTheMicrophoneOfASessionThatHasEnded() async {
        let (hands, _, _, _) = await makeSession()
        hands.micStopped(.unavailable)
        XCTAssertFalse(hands.on, "the map hands a form the session microphone only while the session is on")
        XCTAssertEqual(hands.freshNotice(), .unavailable, "the stop goes to the form as a plain value")
    }

    func testAFormCannotRestartAnEndedSessionsMicrophone() async {
        let (hands, _, _, _) = await makeSession()
        let input = VoiceInput()
        input.useMic(hands.mic)
        XCTAssertTrue(input.mic === hands.mic)
        hands.micStopped(.unavailable)
        // start, stop, tap, close: the tap moves the form to its own microphone, and closing stops that one.
        XCTAssertTrue(input.leaveEndedSession(), "the form left the ended session")
        XCTAssertFalse(input.mic === hands.mic, "the form no longer holds the session's microphone")
        XCTAssertTrue(input.ownsMic, "the form owns the microphone it starts, so closing it stops it")
        input.detach()
        XCTAssertFalse(input.mic.active, "nothing is listening once the form is closed")
        XCTAssertFalse(hands.mic.active, "and the session's microphone was never started")
    }

    func testAPointThatNeverReachesAFormDoesNotRefuseTheNextOne() async {
        // Averaging holds the point while fixes are collected; the person cancels it by hand before any form opens.
        let (hands, capture, _, _) = await makeSession()
        hands.mic.appVisible = true
        capture.averageEnabled = true
        hands.mapHeard(heard("point"))
        await eventually { hands.dropping }
        XCTAssertTrue(hands.dropping, "a point is being collected")
        capture.cancel()
        await eventually { !hands.dropping }
        XCTAssertFalse(hands.dropping, "a point cancelled before its form is over")
        hands.mapHeard(heard("point"))
        XCTAssertFalse(hands.mic.lines.contains("Last point not finished"), "the next point is taken, not refused")
    }

    func testWordsFromACancelledPointAreNotTakenByAFormOpenedByHand() async {
        let (hands, capture, _, _) = await makeSession()
        hands.mic.appVisible = true
        capture.averageEnabled = true
        hands.mapHeard(heard("point cover forty"))
        await wait(0.2)
        capture.cancel()
        await wait(0.2)
        // A form opened by hand now would take the words only if they were ready (VoiceInput.attach asks `carryReady`).
        XCTAssertEqual(hands.mic.carry, "cover forty", "kept until a new point replaces it")
        XCTAssertFalse(hands.mic.carryReady, "but a cancelled point's words are for no form")
        hands.mapHeard(heard("point"))
        XCTAssertNil(hands.mic.carry, "a new point with no words replaces them")
    }

    func testWordsAfterAPointAreReadyOnlyOnceItsFormIsHandedTheMap() async {
        let (hands, _, _, _) = await makeSession()
        hands.mic.appVisible = true
        hands.mapHeard(heard("point cover forty"))
        XCTAssertFalse(hands.mic.carryReady, "placed, but not handed to a form yet")
        // The capture hands the point over in the same step it places it, before the session looks again.
        hands.pointHandedToForm()
        XCTAssertTrue(hands.mic.carryReady, "its form may take them now")
        XCTAssertEqual(hands.mic.carry, "cover forty")
    }

    func testAPointPlacedByHandTakesNoWords() async {
        let (hands, capture, _, _) = await makeSession()
        hands.mic.appVisible = true
        capture.averageEnabled = true
        hands.mapHeard(heard("point cover forty"))
        await eventually { hands.dropping }
        capture.cancel()
        await eventually { !hands.dropping }
        XCTAssertFalse(hands.dropping)
        // A point placed by hand now is handed to its form: it is not the spoken point, so no words are ready.
        hands.pointHandedToForm()
        XCTAssertFalse(hands.mic.carryReady, "the cancelled point's words are not for a point placed by hand")
    }

    func testAFormClosedWithoutTakingReadyWordsDropsThemButNotWordsForTheNextPoint() async {
        let (hands, _, _, _) = await makeSession()
        hands.mic.appVisible = true
        hands.mapHeard(heard("point cover forty"))
        hands.pointHandedToForm()
        hands.formOpen = true
        XCTAssertTrue(hands.mic.carryReady)
        hands.formOpen = false
        XCTAssertNil(hands.mic.carry, "the form never took them, so no later form may")
        // Said inside a form for the next point: not ready, so closing the form keeps them.
        hands.mic.carry = "height two"
        hands.formOpen = true
        hands.formOpen = false
        XCTAssertEqual(hands.mic.carry, "height two", "waiting for the next point")
    }

    func testAFormThatFailsToBuildDoesNotRefuseTheNextPoint() async {
        let (hands, capture, _, _) = await makeSession()
        hands.mic.appVisible = true
        capture.averageEnabled = true
        hands.mapHeard(heard("point"))
        await eventually { hands.dropping }
        // The point was handed to a form that is being built, then the capture is idle with nothing showing.
        hands.formPending = true
        capture.cancel()
        await wait(0.2)
        XCTAssertTrue(hands.dropping, "still a point on its way while its form is being built")
        hands.formPending = false
        XCTAssertFalse(hands.dropping, "the failed form frees the next point")
        hands.mapHeard(heard("point"))
        XCTAssertFalse(hands.mic.lines.contains("Last point not finished"))
    }

    func testASecondPointWhileAFormIsOpeningIsRefusedAndSaid() async {
        let (hands, _, _, box) = await makeSession()
        hands.mic.appVisible = true
        hands.formsBuilding = 1
        hands.mapHeard(Heard(alternatives: ["point"], confidences: []))
        XCTAssertEqual(hands.mic.lines.first, "Last point not finished", "the person is told the second point was not taken")
        XCTAssertFalse(hands.dropping, "and nothing was started that would replace the first form")
        XCTAssertTrue(box.placed.isEmpty)
    }

    func testAnEndedSessionIsKnownToItsMicrophoneWhateverEndedIt() async {
        let (hands, _, _, _) = await makeSession()
        XCTAssertFalse(hands.mic.sessionOver)
        // A form that borrowed it while the session was on.
        let input = VoiceInput()
        input.useMic(hands.mic)
        hands.end()
        XCTAssertTrue(hands.mic.sessionOver, "a form that borrowed it must not start it again")
        XCTAssertTrue(input.leaveEndedSession(), "even with no stop message")
        hands.begin(layer)
        XCTAssertFalse(hands.mic.sessionOver)
    }

    func testAFormDoesNotGoBackToASessionThatIsOver() async {
        let (hands, _, _, _) = await makeSession()
        hands.end()
        let input = VoiceInput()
        let own = input.mic
        input.useMic(hands.mic)
        XCTAssertTrue(input.mic === own, "an ended session is ignored")
        XCTAssertTrue(input.ownsMic, "and the form still owns the microphone it has")
        // Stop and start again: a form opened in the new session borrows its microphone once more.
        hands.begin(layer)
        input.useMic(hands.mic)
        XCTAssertTrue(input.mic === hands.mic, "the restarted session is borrowed again")
        XCTAssertFalse(input.ownsMic)
    }

    func testClosingTheMapClearsWhatWasHeld() async {
        let (hands, _, _, _) = await makeSession()
        let alerts = MapAlertQueue(schedule: { _, _ in })
        hands.alerts = alerts
        alerts.setSheet(true)
        alerts.add(.voice(.unavailable, stop: true))
        hands.micStopped(.unavailable)
        XCTAssertNotNil(hands.problem)
        hands.mapClosed()
        XCTAssertNil(hands.problem, "nothing is left to say on a map that has gone")
        XCTAssertTrue(alerts.pending.isEmpty, "and the queue is emptied with it")
        XCTAssertNil(hands.freshNotice())
        XCTAssertNil(hands.mic.stopped)
    }

    func testTheCoverFlagReachesTheAlertQueue() async {
        let (hands, _, _, _) = await makeSession()
        let alerts = MapAlertQueue(schedule: { _, _ in })
        hands.alerts = alerts
        hands.covered = true
        XCTAssertTrue(alerts.busy, "a form being built holds every alert")
        hands.coverDismissed(stillCovered: false)
        XCTAssertFalse(hands.covered)
    }

    func testANewSessionMakesTheOldOnesEpochStale() async {
        let (hands, _, _, _) = await makeSession()
        let before = hands.epoch
        hands.end()
        hands.begin(layer)
        XCTAssertEqual(hands.epoch, before + 1, "a stop message from the old session is no longer needed")
    }

    func testANoticeIsSaidOnceAndLapsesAfterAMinute() async {
        let (hands, _, _, _) = await makeSession()
        hands.micStopped(.unavailable)
        XCTAssertNil(hands.freshNotice(now: Date().addingTimeInterval(HandsFreeState.noticeLife + 5)), "a notice nobody opened a form for lapses")
        XCTAssertEqual(hands.freshNotice(), .unavailable)
        hands.noticeShown()
        XCTAssertNil(hands.freshNotice(), "a notice already shown is not shown again on a later form")
    }

    func testAStopDuringTheFormsSlideOutStaysUntilTheCoverHasGone() async {
        let (hands, _, _, _) = await makeSession()
        hands.covered = true
        hands.micStopped(.unavailable)
        // The form is leaving but its dismissal has not arrived: still covered, nothing cleared.
        XCTAssertTrue(hands.covered)
        XCTAssertEqual(hands.problem, .unavailable)
        hands.coverDismissed(stillCovered: false)
        XCTAssertFalse(hands.covered)
    }

    func testACoverLeavingWhileAnotherIsUpKeepsTheMapCovered() async {
        let (hands, _, _, _) = await makeSession()
        hands.covered = true
        let tick = hands.coverTick
        hands.coverDismissed(stillCovered: true)
        XCTAssertTrue(hands.covered, "the scanner left but a form is still up")
        XCTAssertEqual(hands.coverTick, tick, "nothing is said until the map is uncovered")
    }

    func testANewSessionDoesNotUncoverAMapWhileAFormIsBeingBuilt() async {
        let (hands, capture, _, _) = await makeSession()
        hands.end()
        hands.covered = true
        hands.formsBuilding = 1
        hands.request(points: [layer], capture: capture)
        XCTAssertTrue(hands.covered, "a form is about to present")
        hands.end()
        hands.formsBuilding = 0
        hands.request(points: [layer], capture: capture)
        XCTAssertFalse(hands.covered, "nothing is being built: a cover whose dismissal never came cannot stay on")
    }

    func testARestrictedSpeechPermissionHasNoSettingsButton() async {
        XCTAssertFalse(VoiceProblem.restricted.opensSettings, "Screen Time or a device policy cannot be fixed in the app's Settings")
        XCTAssertTrue(VoiceProblem.noMicrophone.opensSettings)
        let (hands, capture, _, _) = await makeSession()
        hands.end()
        let saved = VoiceProblem.preflight
        defer { VoiceProblem.preflight = saved }
        VoiceProblem.preflight = { .restricted }
        hands.request(points: [layer], capture: capture)
        XCTAssertEqual(hands.problem, .restricted)
        XCTAssertFalse(hands.problemIsStop, "a session that never started did not stop")
    }

    func testAMicrophoneThatCannotListenEndsTheSessionAndSaysWhy() async {
        for (status, why) in [(SpeechStatus.noPermission, VoiceProblem.noPermission), (.unavailable, .unavailable), (.noLanguagePack, .noLanguagePack)] {
            let (hands, _, _, _) = await makeSession()
            hands.micStopped(.listening)
            XCTAssertTrue(hands.on, "a microphone that is listening keeps the session")
            XCTAssertNil(hands.problem)
            hands.micStopped(status)
            XCTAssertFalse(hands.on, "\(status) left the session on with nothing listening")
            XCTAssertEqual(hands.problem, why)
            XCTAssertTrue(hands.problemIsStop, "a session that was on says it stopped")
            XCTAssertEqual(hands.mic.stopped, why, "the open form shows why it stopped listening")
        }
    }

    func testPointDropsAtTheFixAndKeepsTheWordsAfterIt() async {
        let (hands, _, _, box) = await makeSession()
        hands.mapHeard(heard("point cover forty"))
        await eventually { box.placed.count >= 1 }
        XCTAssertEqual(box.placed.count, 1)
        XCTAssertEqual(hands.mic.carry, "cover forty", "what follows point is for the new record's form")
    }

    func testEveryPointWithNoFixIsAnswered() async {
        let (hands, _, _, box) = await makeSession(withFix: false)
        hands.mapHeard(heard("point"))
        hands.mapHeard(heard("point"))
        await wait(0.2)
        XCTAssertTrue(box.placed.isEmpty)
        XCTAssertEqual(hands.mic.lines.filter { $0 == "No GPS fix yet" }.count, 2)
        XCTAssertNil(hands.mic.carry)
        XCTAssertFalse(hands.dropping)
    }

    func testPointIsRefusedWithTheScreenOff() async {
        let (hands, _, _, box) = await makeSession()
        hands.mic.appVisible = false
        hands.mapHeard(heard("point cover forty"))
        await wait(0.2)
        XCTAssertTrue(box.placed.isEmpty)
        XCTAssertNil(hands.mic.carry)
        XCTAssertEqual(hands.mic.lines.first, "Screen is off")
    }

    func testPauseIgnoresPointUntilResume() async {
        let (hands, _, _, box) = await makeSession()
        hands.mapHeard(heard("pause"))
        hands.mapHeard(heard("point"))
        await wait(0.2)
        XCTAssertTrue(box.placed.isEmpty)
        hands.mapHeard(heard("resume"))
        hands.mapHeard(heard("point"))
        await eventually { box.placed.count >= 1 }
        XCTAssertEqual(box.placed.count, 1)
    }

    func testPointSaidOverAFormDropsTheNextOnceItHasClosed() async {
        let (hands, _, _, box) = await makeSession()
        hands.formOpen = true
        hands.requestNext()
        hands.formOpen = false
        await eventually { box.placed.count >= 1 }
        XCTAssertEqual(box.placed.count, 1)
    }

    func testNextPointOffScreenIsRefusedNotPostponed() async {
        let (hands, _, _, box) = await makeSession()
        hands.mic.carry = "cover forty"
        hands.mic.appVisible = false
        hands.requestNext()
        hands.mic.appVisible = true
        hands.formOpen = false
        await wait(1.0)
        XCTAssertTrue(box.placed.isEmpty, "a point dropped later would be where the person has already walked on from")
        XCTAssertNil(hands.mic.carry)
    }

    func testSeveralLayersAskWhichFirstAndAPointLayerStartsTheSession() async {
        let other = CaptureTemplate(dataLayerId: "d", layerKey: "more", label: "More", kind: .point)
        let source = Source()
        let capture = CaptureModel(source: source, rules: Rules(), geometry: Geometry(), onPlaced: { _ in })
        capture.setTemplates([layer, other])
        let hands = HandsFreeState(listens: false)
        hands.bind(capture)
        hands.request(points: [layer, other], capture: capture)
        XCTAssertTrue(hands.awaitingPick)
        XCTAssertFalse(hands.on)
        capture.choose(other)
        await eventually { hands.on }
        XCTAssertTrue(hands.on)
        XCTAssertEqual(hands.template, other)
        XCTAssertFalse(hands.awaitingPick)
    }
}
