// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import XCTest
@testable import GratisField

@MainActor
private final class WalkSource: FixSource {
    var permission: LocationPermission = .granted
    private let subject = CurrentValueSubject<GpsFix?, Never>(nil)
    var fix: GpsFix? { subject.value }
    var fixes: AnyPublisher<GpsFix?, Never> { subject.eraseToAnyPublisher() }
    func send(_ f: GpsFix?) { subject.send(f) }
}

@MainActor
final class ShapeWalkerTests: XCTestCase {
    private var base: Int64 = 0
    private var tick: Int64 = 0

    override func setUp() async throws {
        base = GpsFix.nowElapsedMs()
        tick = 0
    }

    /// A fix `metres` north of `lat`, one second after the last one. A degree of latitude is about 111,195 m.
    private func fix(_ lat: Double, acc: Double = 3) -> GpsFix {
        tick += 1000
        return GpsFix(lat: lat, lon: -117.2, accuracyM: acc, fixAtMs: 1, elapsedMs: base + tick)
    }

    private func settle() async { for _ in 0..<20 { await Task.yield() } }

    func testPointsFollowTheFixesWhileTheWalkRunsAndStopWhenItStops() async {
        let source = WalkSource()
        var kept: [[LatLon]] = []
        var starts = 0, stops = 0
        let walker = ShapeWalker(source: source, startKeepAlive: { starts += 1; return true }, stopKeepAlive: { stops += 1 },
                                 requiredAccuracyM: { nil }, onPoints: { _, pts in kept.append(pts) })
        var lat = 33.0
        source.send(fix(lat))
        walker.start(key: "path", current: [])
        await settle()
        XCTAssertTrue(walker.state.running)
        XCTAssertEqual(starts, 1, "background location is switched on for the walk")
        lat += 5 / 111_195.0
        source.send(fix(lat))
        lat += 5 / 111_195.0
        source.send(fix(lat))
        XCTAssertEqual(kept.last?.count, 3)
        walker.stop()
        XCTAssertEqual(stops, 1)
        XCTAssertFalse(walker.state.running)
        lat += 10 / 111_195.0
        source.send(fix(lat))
        XCTAssertEqual(kept.last?.count, 3, "nothing is added once it stopped")
    }

    func testFixesLooserThanTheRequiredAccuracyAreSkippedCountedAndSaid() async {
        let source = WalkSource()
        var kept: [[LatLon]] = []
        let walker = ShapeWalker(source: source, startKeepAlive: { true }, stopKeepAlive: {}, requiredAccuracyM: { 5 },
                                 onPoints: { _, pts in kept.append(pts) })
        var lat = 33.0
        source.send(fix(lat, acc: 4))
        walker.start(key: "path", current: [])
        await settle()
        let before = kept.last?.count ?? 0
        lat += 5 / 111_195.0
        source.send(fix(lat, acc: 12))
        lat += 5 / 111_195.0
        source.send(fix(lat, acc: 12))
        XCTAssertEqual(kept.last?.count ?? 0, before)
        XCTAssertEqual(walker.state.skipped, 2)
        XCTAssertTrue(walker.state.waitingForBetterFix)
        XCTAssertEqual(walker.state.requiredM, 5)
        lat += 5 / 111_195.0
        source.send(fix(lat, acc: 4))
        XCTAssertFalse(walker.state.waitingForBetterFix)
        XCTAssertEqual(kept.last?.count ?? 0, before + 1)
        walker.stop()
    }

    func testNoPermissionMeansNoWalk() async {
        let source = WalkSource()
        source.permission = .denied
        var starts = 0
        let walker = ShapeWalker(source: source, startKeepAlive: { starts += 1; return true }, stopKeepAlive: {},
                                 requiredAccuracyM: { nil }, onPoints: { _, _ in })
        walker.start(key: "path", current: [])
        XCTAssertFalse(walker.state.running)
        XCTAssertTrue(walker.state.noFix)
        XCTAssertEqual(starts, 0)
    }

    func testSigningOutEndsEveryWalkAndGivesBackTheReceiver() async {
        let source = WalkSource()
        var held = 0, released = 0
        let walker = ShapeWalker(source: source, startKeepAlive: { true }, stopKeepAlive: {},
                                 acquire: { held += 1; return { released += 1 } }, requiredAccuracyM: { nil }, onPoints: { _, _ in })
        source.send(fix(33))
        walker.start(key: "path", current: [])
        await settle()
        XCTAssertEqual(held, 1, "the walk keeps its own claim on the receiver")
        ShapeWalker.stopAll()
        XCTAssertFalse(walker.state.running)
        XCTAssertEqual(released, 1)
    }

    func testAReceiverThatGoesQuietIsSaidSoInsteadOfStillRecording() async throws {
        let source = WalkSource()
        let walker = ShapeWalker(source: source, startKeepAlive: { true }, stopKeepAlive: {}, requiredAccuracyM: { nil }, onPoints: { _, _ in })
        walker.start(key: "path", current: [])
        XCTAssertFalse(walker.state.noFix)
        try await Task.sleep(nanoseconds: 1_600_000_000)
        XCTAssertTrue(walker.state.noFix, "no fix has ever arrived")
        walker.stop()
    }

    func testStartingAWalkTellsTheFormSoItCanKeepItsDraft() async {
        let source = WalkSource()
        var told: [String] = []
        let walker = ShapeWalker(source: source, startKeepAlive: { true }, stopKeepAlive: {}, onStarted: { told.append($0) },
                                 requiredAccuracyM: { nil }, onPoints: { _, _ in })
        walker.start(key: "path", current: [])
        XCTAssertEqual(told, ["path"])
        walker.stop()
    }

    func testSomeoneElseSigningInEndsTheWalkButTheSamePersonDoesNot() async {
        let source = WalkSource()
        let walker = ShapeWalker(source: source, startKeepAlive: { true }, stopKeepAlive: {}, owner: "user-a",
                                 requiredAccuracyM: { nil }, onPoints: { _, _ in })
        source.send(fix(33))
        walker.start(key: "path", current: [])
        ShapeWalker.stopIfNotFor("user-a")
        XCTAssertTrue(walker.state.running, "a session that ran out and came back keeps its walk")
        ShapeWalker.stopIfNotFor("user-b")
        XCTAssertFalse(walker.state.running)
    }
}
