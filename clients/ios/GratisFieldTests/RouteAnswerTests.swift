// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class RouteAnswerTests: XCTestCase {
    private let a = LatLon(lat: 35, lon: -80)
    private let b = LatLon(lat: 35.01, lon: -80)
    private let c = LatLon(lat: 35.02, lon: -80)

    func testAnAnswerHoldsOnlyTheStopsAndTheModeNothingThePortalOwns() {
        let made = RouteAnswer.answer(stops: [a, b], profile: "bicycle")
        guard case .object(let obj) = made else { return XCTFail("not an object") }
        XCTAssertEqual(Set(obj.keys), ["waypoints", "profile"])
        XCTAssertEqual(obj["profile"], JSONValue.string("bicycle"))
        let read = RouteAnswer.read(made)
        XCTAssertEqual(read?.stops, [a, b])
        XCTAssertEqual(read?.profile, "bicycle")
        XCTAssertNil(read?.state)
    }

    func testReadsWhatThePortalStoredAndOlderModeNames() {
        let stored = JSONValue.parse("""
        {"waypoints":[[-80,35],[-80,35.01]],"profile":"walking","routeState":"engine","distanceMeters":4200,"durationSec":720,
         "geometry":{"type":"LineString","coordinates":[[-80,35],[-80,35.005],[-80,35.01]]}}
        """)
        let r = RouteAnswer.read(stored)
        XCTAssertEqual(r?.profile, "pedestrian")
        XCTAssertEqual(r?.state, .engine)
        XCTAssertEqual(r?.road, RouteAnswer.Road(meters: 4200, seconds: 720))
        XCTAssertEqual(r?.line?.count, 3)
    }

    func testAPendingOrStraightRouteHasNoRoadFigures() {
        let pending = JSONValue.parse(#"{"waypoints":[[-80,35],[-80,35.01]],"profile":"auto","routeState":"pending"}"#)
        XCTAssertEqual(RouteAnswer.read(pending)?.state, .pending)
        XCTAssertNil(RouteAnswer.read(pending)?.road)
        let straight = JSONValue.parse(#"{"waypoints":[[-80,35],[-80,35.01]],"profile":"auto","routeState":"straight","distanceMeters":10,"durationSec":5}"#)
        XCTAssertNil(RouteAnswer.read(straight)?.road)
    }

    func testAnAnswerWithNoUsableStopsReadsAsNothing() {
        XCTAssertNil(RouteAnswer.read(nil))
        XCTAssertNil(RouteAnswer.read(.string("x")))
        XCTAssertNil(RouteAnswer.read(JSONValue.parse(#"{"waypoints":[]}"#)))
        XCTAssertNil(RouteAnswer.read(JSONValue.parse(#"{"waypoints":[[-80,95]]}"#)))
        XCTAssertNil(RouteAnswer.read(JSONValue.parse(#"{"waypoints":[["x",1]]}"#)))
    }

    func testLimitsStayInsideThePortalsAndProblemsAreNamed() {
        XCTAssertEqual(RouteAnswer.maxFor(nil), 10)
        XCTAssertEqual(RouteAnswer.maxFor(50), 10)
        XCTAssertEqual(RouteAnswer.maxFor(4), 4)
        XCTAssertEqual(RouteAnswer.minFor(nil, max: 10), 2)
        XCTAssertEqual(RouteAnswer.minFor(3, max: 4), 3)
        XCTAssertEqual(RouteAnswer.problem([a], min: 2, max: 10), .tooFew)
        XCTAssertEqual(RouteAnswer.problem([a, b, c], min: 2, max: 2), .tooMany)
        XCTAssertEqual(RouteAnswer.problem([a, a], min: 2, max: 10), .samePlace)
        XCTAssertNil(RouteAnswer.problem([a, b, c], min: 2, max: 10))
        XCTAssertEqual(RouteAnswer.problem([], min: 2, max: 10), .tooFew)
    }

    func testModesOfferedFollowTheQuestion() {
        XCTAssertEqual(RouteAnswer.offered([]), RouteAnswer.profiles)
        XCTAssertEqual(RouteAnswer.offered(["walking", "auto", "pedestrian", "nope"]), ["pedestrian", "auto"])
        XCTAssertEqual(RouteAnswer.startProfile("walking", offered: ["pedestrian", "auto"]), "pedestrian")
        XCTAssertEqual(RouteAnswer.startProfile("bicycle", offered: ["pedestrian", "auto"]), "pedestrian")
    }

    func testSameAsIgnoresTheLineAndMovingKeepsTheOthersInOrder() {
        let stored = RouteAnswer.read(RouteAnswer.answer(stops: [a, b], profile: "auto"))
        XCTAssertTrue(RouteAnswer.sameAs(stored, stops: [a, b], profile: "auto"))
        XCTAssertFalse(RouteAnswer.sameAs(stored, stops: [a, b], profile: "bicycle"))
        XCTAssertFalse(RouteAnswer.sameAs(stored, stops: [b, a], profile: "auto"))
        XCTAssertFalse(RouteAnswer.sameAs(nil, stops: [a, b], profile: "auto"))
        XCTAssertEqual(RouteAnswer.move([a, b, c], from: 0, to: 2), [b, c, a])
        XCTAssertEqual(RouteAnswer.move([a, b, c], from: 1, to: 1), [a, b, c])
    }

    func testTimeRoundsToWholeMinutesWithAtLeastOne() {
        XCTAssertEqual(RouteAnswer.time(10).minutes, 1)
        XCTAssertEqual(RouteAnswer.time(10).hours, 0)
        XCTAssertEqual(RouteAnswer.time(720).minutes, 12)
        XCTAssertEqual(RouteAnswer.time(3900).hours, 1)
        XCTAssertEqual(RouteAnswer.time(3900).minutes, 5)
    }

    func testTheMapDrawsADottedLineUntilThePortalDrawsTheRoad() {
        XCTAssertEqual(RouteAnswer.sketchJSON([], road: nil, selected: nil), CaptureSketch.empty)
        let dotted = RouteAnswer.sketchJSON([a, b], road: nil, selected: 1)
        XCTAssertTrue(dotted.contains("\"dashed\":true"))
        XCTAssertEqual(dotted.components(separatedBy: "\"Point\"").count - 1, 2)
        let solid = RouteAnswer.sketchJSON([a, b], road: [a, c, b], selected: nil)
        XCTAssertFalse(solid.contains("dashed"))
        XCTAssertTrue(solid.contains("LineString"))
    }

    func testAnAnswerIsDescribedByItsStopsAndLength() {
        XCTAssertNil(RouteAnswer.describe(nil))
        let text = RouteAnswer.describe(RouteAnswer.answer(stops: [a, b, c], profile: "auto"), locale: Locale(identifier: "en_US"))
        XCTAssertNotNil(text)
        XCTAssertTrue(text?.contains("3") == true)
    }
}
