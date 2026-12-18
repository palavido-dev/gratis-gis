// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import XCTest
@testable import GratisField

private func fix(_ lat: Double, lon: Double = -117.2, acc: Double? = 3, at: Int64) -> GpsFix {
    GpsFix(lat: lat, lon: lon, accuracyM: acc, fixAtMs: 1, elapsedMs: at)
}

/// 0.00005 degrees of latitude is about 5.6 m.
private let step = 0.00005

final class StreamRecorderTests: XCTestCase {
    func testTheFirstFixIsKeptAndTheNextOnlyAfterTheSpacing() {
        var r = StreamRecorder(StreamPolicy())
        XCTAssertEqual(r.offer(fix(33, at: 1000), last: nil), .keep)
        let last = LatLon(lat: 33, lon: -117.2)
        XCTAssertEqual(r.offer(fix(33 + 0.00001, at: 2000), last: last), .skip, "1 m is under the 3 m spacing")
        XCTAssertEqual(r.offer(fix(33 + step, at: 3000), last: last), .keep)
    }

    func testALooseOrUnknownFixIsSkippedAndCounted() {
        var r = StreamRecorder(StreamPolicy(maxAccuracyM: 10))
        XCTAssertEqual(r.offer(fix(33, acc: 12, at: 1000), last: nil), .skipAccuracy)
        XCTAssertEqual(r.offer(fix(33, acc: nil, at: 2000), last: nil), .skipAccuracy)
        XCTAssertEqual(r.offer(fix(33, acc: 10, at: 3000), last: nil), .keep)
        var open = StreamRecorder(StreamPolicy(maxAccuracyM: nil))
        XCTAssertEqual(open.offer(fix(33, acc: 900, at: 1000), last: nil), .keep, "no limit keeps any fix")
    }

    func testAnOldFixIsSkippedAndTheTimeRuleNeedsMovement() {
        var r = StreamRecorder(StreamPolicy(distanceM: nil, intervalMs: 5000))
        let a = LatLon(lat: 33, lon: -117.2)
        XCTAssertEqual(r.offer(fix(33, at: 10_000), last: nil), .keep)
        XCTAssertEqual(r.offer(fix(33 + 0.00001, at: 12_000), last: a), .skip)
        XCTAssertEqual(r.offer(fix(33 + 0.00001, at: 9_000), last: a), .skip, "older than the last kept")
        XCTAssertEqual(r.offer(fix(33, at: 16_000), last: a), .skip, "standing still never drops a vertex")
        XCTAssertEqual(r.offer(fix(33 + 0.00001, at: 16_000), last: a), .keep)
    }

    func testAPolicyWithNeitherRuleFallsBackToTheDefaultSpacing() {
        var r = StreamRecorder(StreamPolicy(distanceM: nil, intervalMs: nil))
        let a = LatLon(lat: 33, lon: -117.2)
        XCTAssertEqual(r.offer(fix(33, at: 1000), last: nil), .keep)
        XCTAssertEqual(r.offer(fix(33 + 0.00001, at: 2000), last: a), .skip)
        XCTAssertEqual(r.offer(fix(33 + step, at: 3000), last: a), .keep)
    }
}

final class ThinTests: XCTestCase {
    private func line(_ lats: [Double]) -> [LatLon] { lats.enumerated().map { LatLon(lat: $1, lon: -117.2 + Double($0) * 0.00005) } }

    func testPointsOnAStraightLineGoAndTheEndsStay() {
        let v = (0..<6).map { LatLon(lat: 33, lon: -117.2 + Double($0) * 0.00005) }
        XCTAssertEqual(Thin.simplify(v, toleranceM: 0.5), [0, 5])
    }

    func testABendStays() {
        let v = [LatLon(lat: 33, lon: -117.2), LatLon(lat: 33, lon: -117.1999), LatLon(lat: 33.0001, lon: -117.1999)]
        XCTAssertEqual(Thin.simplify(v, toleranceM: 0.5), [0, 1, 2])
    }

    func testHandPlacedVerticesAlwaysSurvive() {
        let v = (0..<6).map { LatLon(lat: 33, lon: -117.2 + Double($0) * 0.00005) }
        XCTAssertEqual(Thin.simplify(v, toleranceM: 0.5, keep: [2, 3]), [0, 2, 3, 5])
    }

    func testTwoVerticesAreNeverThinned() {
        let v = [LatLon(lat: 33, lon: -117.2), LatLon(lat: 33, lon: -117.2)]
        XCTAssertEqual(Thin.simplify(v, toleranceM: 0.5), [0, 1])
    }
}

@MainActor
private final class StreamSource: FixSource {
    var permission: LocationPermission = .granted
    private let subject = CurrentValueSubject<GpsFix?, Never>(nil)
    var fix: GpsFix? { subject.value }
    var fixes: AnyPublisher<GpsFix?, Never> { subject.eraseToAnyPublisher() }
    func send(_ f: GpsFix?) { subject.send(f) }
}

@MainActor
private final class FakeKeepAlive: StreamKeepAlive {
    var allowed = true
    var started = 0
    var stopped = 0
    func startKeepAlive() -> Bool { started += 1; return allowed }
    func stopKeepAlive() { stopped += 1 }
}

private struct NoRules: GpsRuling {
    func judge(accuracyM: Double?, collectionM: Double?, userM: Double?) async throws -> FixVerdict { .noRequirement }
    func stampGps(fields: JSONValue, properties: JSONObject, geometry: JSONValue?, fix: GpsFix?, requiredAccuracyM: Double?) async throws -> JSONObject { properties }
}

private struct NoProblems: GeometryChecking {
    func validate(_ geometry: JSONValue, kind: GeometryKind) async throws -> [GeometryProblem] { [] }
}

@MainActor
final class StreamCaptureTests: XCTestCase {
    private let lineLayer = CaptureTemplate(dataLayerId: "d", layerKey: "ln", label: "Lines", kind: .line)
    private let pointLayer = CaptureTemplate(dataLayerId: "d", layerKey: "pts", label: "Points", kind: .point)
    /// Taken when each test starts: XCTest builds every test case up front, so a stored property would be stale by now.
    private var base: Int64 = 0

    override func setUp() async throws {
        base = GpsFix.nowElapsedMs()
    }

    private func make(_ src: StreamSource, keep: FakeKeepAlive? = nil, placed: @escaping (PlacedFeature) -> Void = { _ in }) async -> CaptureModel {
        let m = CaptureModel(source: src, rules: NoRules(), geometry: NoProblems(), keepAlive: keep, onPlaced: placed)
        m.setTemplates([lineLayer, pointLayer])
        await m.setRequirement(collectionM: nil, userM: nil)
        m.choose(lineLayer)
        return m
    }

    /// A fix `i` seconds after the base time, `i` steps north.
    private func walk(_ i: Int, acc: Double? = 3) -> GpsFix {
        GpsFix(lat: 33 + Double(i) * step, lon: -117.2, accuracyM: acc, fixAtMs: 1, elapsedMs: base + Int64(i) * 1000)
    }

    func testSpacingChangedMidStreamAppliesToTheNextFix() async {
        let src = StreamSource()
        let m = await make(src)
        m.startStream()
        m.setStreamSpacing(distanceM: nil, intervalMs: 10_000)
        XCTAssertNil(m.streamPolicy.distanceM)
        XCTAssertEqual(m.streamPolicy.intervalMs, 10_000)
    }

    func testSpacingIsSavedOnTheDevice() {
        let suite = UserDefaults(suiteName: "stream-spacing-test")!
        suite.removePersistentDomain(forName: "stream-spacing-test")
        let a = AppSettings(defaults: suite)
        XCTAssertEqual(a.streamDistanceM, StreamPolicy.defaultDistanceM)
        a.setStreamSpacing(distanceM: nil, intervalMs: 10_000)
        a.setStreamFeet(true)
        let b = AppSettings(defaults: suite)
        XCTAssertNil(b.streamDistanceM)
        XCTAssertEqual(b.streamIntervalMs, 10_000)
        XCTAssertEqual(b.streamFeet, true)
    }

    func testWalkingDropsAVertexPerSpacingAndLooseFixesAreCounted() async {
        let src = StreamSource()
        src.send(walk(0))
        let m = await make(src)
        m.startStream()
        XCTAssertEqual(m.stream, .running)
        XCTAssertEqual(m.vertices.count, 1, "the fix on screen is the first vertex")
        src.send(walk(1))
        src.send(walk(2, acc: 40))
        src.send(walk(3))
        XCTAssertEqual(m.vertices.count, 3)
        XCTAssertEqual(m.streamSkipped, 1)
        XCTAssertEqual(m.vertexAt.compactMap { $0 }.count, 3)
    }

    func testPauseStopsFollowingButAHandVertexStillWorksAndResumeContinues() async {
        let src = StreamSource()
        src.send(walk(0))
        let m = await make(src)
        m.startStream()
        m.pauseStream()
        src.send(walk(1))
        XCTAssertEqual(m.vertices.count, 1)
        m.placeAtCrosshair(LatLon(lat: 34, lon: -117))
        XCTAssertEqual(m.vertices.count, 2)
        XCTAssertNil(m.vertexAt.last!, "a hand-placed vertex has no stream time")
        m.resumeStream()
        XCTAssertEqual(m.stream, .running)
        src.send(walk(5))
        XCTAssertGreaterThanOrEqual(m.vertices.count, 2)
    }

    func testAPointCannotStreamAndNeedsPermission() async {
        let src = StreamSource()
        src.send(walk(0))
        let m = await make(src)
        m.choose(pointLayer)
        m.startStream()
        XCTAssertEqual(m.stream, .off)
        m.choose(lineLayer)
        src.permission = .approximateOnly
        m.startStream()
        XCTAssertEqual(m.stream, .off)
        XCTAssertEqual(m.notice, .noFix)
    }

    func testUndoRecentDropsOnlyTheLastTenSecondsOfStreamedVertices() async {
        let src = StreamSource()
        let m = await make(src)
        m.placeAtCrosshair(LatLon(lat: 32, lon: -117))
        m.startStream()
        for i in stride(from: 0, through: 30, by: 1) { src.send(walk(i)) }
        let before = m.vertices.count
        XCTAssertGreaterThan(before, 5)
        m.undoRecent()
        XCTAssertLessThan(m.vertices.count, before)
        XCTAssertGreaterThan(m.vertices.count, 1, "older vertices stay")
        XCTAssertEqual(m.vertices.count, m.vertexAt.count)
        // Nothing but the hand placed vertex left: undo keeps going one vertex at a time.
        for _ in 0..<5 { m.undoRecent() }
        XCTAssertEqual(m.vertices.count, m.vertexAt.count)
    }

    func testTheKeepAliveStartsWithStreamingAndStopsOnPauseAndFinish() async {
        let src = StreamSource()
        src.send(walk(0))
        let keep = FakeKeepAlive()
        let m = await make(src, keep: keep)
        m.startStream()
        XCTAssertEqual(keep.started, 1)
        XCTAssertTrue(m.streamKeptAlive)
        m.pauseStream()
        XCTAssertEqual(keep.stopped, 1 + 1, "choose() stops it once, pause once more")
        keep.allowed = false
        m.resumeStream()
        XCTAssertFalse(m.streamKeptAlive, "no precise location: the notice shows")
    }

    func testFinishThinsAStraightWalkToItsEndsAndKeepsHandVertices() async {
        var got: PlacedFeature?
        let src = StreamSource()
        src.send(walk(0))
        let m = await make(src) { got = $0 }
        m.startStream()
        for i in 1...6 { src.send(walk(i)) }
        XCTAssertEqual(m.vertices.count, 7)
        m.finish()
        for _ in 0..<100 where got == nil { try? await Task.sleep(nanoseconds: 10_000_000) }
        guard case .object(let g)? = got?.geometry, case .array(let coords)? = g["coordinates"] else { return XCTFail("no geometry") }
        XCTAssertEqual(coords.count, 2, "a straight walk keeps only its ends")
        XCTAssertEqual(m.stream, .off)
    }
}
