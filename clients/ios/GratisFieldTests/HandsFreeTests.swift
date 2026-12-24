// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import XCTest
@testable import GratisField

@MainActor
private final class Source: FixSource {
    var permission: LocationPermission = .granted
    private let subject = CurrentValueSubject<GpsFix?, Never>(nil)
    var fix: GpsFix? { subject.value }
    var fixes: AnyPublisher<GpsFix?, Never> { subject.eraseToAnyPublisher() }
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
        return (hands, capture, source, box)
    }

    /// The session holds the capture model weakly, so the test keeps it (and the fix source) alive.
    private var alive: [AnyObject] = []

    final class Box { var placed: [PlacedFeature] = [] }

    private func heard(_ text: String) -> Heard { Heard(alternatives: [text], confidences: []) }

    private func wait(_ seconds: Double) async { try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000)) }

    // MARK: starting never ends in silence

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
        await wait(0.3)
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
        await wait(0.3)
        XCTAssertEqual(box.placed.count, 1)
    }

    func testPointSaidOverAFormDropsTheNextOnceItHasClosed() async {
        let (hands, _, _, box) = await makeSession()
        hands.formOpen = true
        hands.requestNext()
        hands.formOpen = false
        await wait(1.0)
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
        await wait(0.3)
        XCTAssertTrue(hands.on)
        XCTAssertEqual(hands.template, other)
        XCTAssertFalse(hands.awaitingPick)
    }
}
