// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// Android's `NavigationTest`, plus the working of the panel's state.
final class NavigationTests: XCTestCase {
    private func geo(_ text: String) -> JSONValue? { JSONValue.parse(text) }

    private func fix(lat: Double = 0, lon: Double = 0, accuracy: Double? = 4, speed: Double? = nil, course: Double? = nil, at: Int64) -> GpsFix {
        GpsFix(lat: lat, lon: lon, accuracyM: accuracy, headingDeg: course, speedMps: speed, fixAtMs: 1, elapsedMs: at)
    }

    func testAFixOlderThanTheStaleLimitIsNotSteeredBy() {
        let f = fix(lat: 1, lon: 2, at: 100_000)
        XCTAssertNotNil(Navigation.liveFix(f, nowElapsedMs: 109_000))
        XCTAssertNil(Navigation.liveFix(f, nowElapsedMs: 111_000))
        XCTAssertNil(Navigation.liveFix(nil, nowElapsedMs: 5))
    }

    func testADegreeOfLatitudeIsAbout111Km() {
        XCTAssertEqual(Navigation.distanceMetres(LatLon(lat: 0, lon: 0), LatLon(lat: 1, lon: 0)), 111_195, accuracy: 300)
    }

    func testBearingsPointTheCardinalWays() {
        let o = LatLon(lat: 0, lon: 0)
        XCTAssertEqual(Navigation.bearingDegrees(o, LatLon(lat: 1, lon: 0)), 0, accuracy: 0.5)
        XCTAssertEqual(Navigation.bearingDegrees(o, LatLon(lat: 0, lon: 1)), 90, accuracy: 0.5)
        XCTAssertEqual(Navigation.bearingDegrees(o, LatLon(lat: -1, lon: 0)), 180, accuracy: 0.5)
        XCTAssertEqual(Navigation.bearingDegrees(o, LatLon(lat: 0, lon: -1)), 270, accuracy: 0.5)
    }

    func testTurnsTakeTheShortWay() {
        XCTAssertEqual(Navigation.signedTurn(350, 10), 20, accuracy: 1e-9)
        XCTAssertEqual(Navigation.signedTurn(10, 350), -20, accuracy: 1e-9)
    }

    func testAPointIsItsOwnTarget() {
        XCTAssertEqual(Navigation.target(geo(#"{"type":"Point","coordinates":[2,1]}"#), from: LatLon(lat: 0, lon: 0)), LatLon(lat: 1, lon: 2))
    }

    func testALineIsApproachedAtItsNearestSpot() throws {
        let t = try XCTUnwrap(Navigation.target(geo(#"{"type":"LineString","coordinates":[[0,0],[0,2]]}"#), from: LatLon(lat: 1, lon: 0.5)))
        XCTAssertEqual(t.lon, 0, accuracy: 1e-6)
        XCTAssertEqual(t.lat, 1, accuracy: 1e-3)
    }

    func testInsideAPolygonYouHaveArrivedOutsideYouHeadForTheEdge() throws {
        let poly = geo(#"{"type":"Polygon","coordinates":[[[0,0],[2,0],[2,2],[0,2],[0,0]]]}"#)
        XCTAssertEqual(Navigation.target(poly, from: LatLon(lat: 1, lon: 1)), LatLon(lat: 1, lon: 1))
        let edge = try XCTUnwrap(Navigation.target(poly, from: LatLon(lat: 1, lon: 5)))
        XCTAssertEqual(edge.lon, 2, accuracy: 1e-6)
    }

    func testNoGeometryNoTarget() {
        XCTAssertNil(Navigation.target(nil, from: LatLon(lat: 0, lon: 0)))
        XCTAssertNil(Navigation.target(geo(#"{"type":"Polygon","coordinates":[]}"#), from: LatLon(lat: 0, lon: 0)))
    }

    func testArrivalFollowsAccuracyBetweenThreeAndTenMetres() {
        XCTAssertEqual(Navigation.arrivalRadiusMetres(1), 3)
        XCTAssertEqual(Navigation.arrivalRadiusMetres(6), 6)
        XCTAssertEqual(Navigation.arrivalRadiusMetres(50), 10)
        XCTAssertEqual(Navigation.arrivalRadiusMetres(nil), 3)
    }

    func testCourseWinsWhileMovingAndCompassWhileStill() {
        let moving = Navigation.chooseHeading(speedMps: 1.5, courseDeg: 90, compassDeg: 10)
        XCTAssertEqual(moving.source, .course)
        XCTAssertEqual(moving.degrees, 90)
        XCTAssertEqual(Navigation.chooseHeading(speedMps: 0, courseDeg: 90, compassDeg: 10).source, .compass)
        XCTAssertEqual(Navigation.chooseHeading(speedMps: nil, courseDeg: nil, compassDeg: nil).source, .none)
    }

    func testASwingingCompassIsFlaggedOnlyWithAFullWindow() {
        let wild: [Double] = (0..<20).map { $0 % 2 == 0 ? 0 : 120 }
        XCTAssertTrue(Navigation.compassUnsteady(wild))
        XCTAssertFalse(Navigation.compassUnsteady(Array(wild.prefix(10))))
        XCTAssertFalse(Navigation.compassUnsteady((0..<20).map { 90 + Double($0) * 0.5 }))
    }

    func testHeadingOrientationFollowsTheScreenWithLandscapeSidesSwapped() {
        XCTAssertEqual(CompassService.deviceOrientation(for: .portrait), .portrait)
        XCTAssertEqual(CompassService.deviceOrientation(for: .portraitUpsideDown), .portraitUpsideDown)
        XCTAssertEqual(CompassService.deviceOrientation(for: .landscapeLeft), .landscapeRight)
        XCTAssertEqual(CompassService.deviceOrientation(for: .landscapeRight), .landscapeLeft)
        XCTAssertEqual(CompassService.deviceOrientation(for: .unknown), .portrait)
    }

    func testThePanelTurnsTheArrowTowardTheFeature() throws {
        // Standing at the origin facing north (compass 0), the feature due east: turn right 90.
        let state = NavigationState.make(fix: fix(at: 1000), nowElapsedMs: 1500, geometry: geo(#"{"type":"Point","coordinates":[0.001,0]}"#), compass: 0)
        XCTAssertFalse(state.stale)
        XCTAssertFalse(state.arrived)
        XCTAssertEqual(try XCTUnwrap(state.turn), 90, accuracy: 0.5)
        XCTAssertEqual(try XCTUnwrap(state.distance), 111, accuracy: 2)
        XCTAssertEqual(state.heading.source, .compass)
    }

    func testAStaleFixIsSaidSoAndHasNoArrow() {
        let state = NavigationState.make(fix: fix(at: 1000), nowElapsedMs: 20_000, geometry: geo(#"{"type":"Point","coordinates":[1,1]}"#), compass: 0)
        XCTAssertTrue(state.stale)
        XCTAssertNil(state.here)
        XCTAssertNil(state.turn)
    }

    func testNoFixYetIsNotStale() {
        let state = NavigationState.make(fix: nil, nowElapsedMs: 5, geometry: geo(#"{"type":"Point","coordinates":[1,1]}"#), compass: 0)
        XCTAssertFalse(state.stale)
        XCTAssertNil(state.here)
    }

    func testWithinTheArrivalRadiusYouHaveArrived() {
        let state = NavigationState.make(fix: fix(accuracy: 2, at: 1000), nowElapsedMs: 1100, geometry: geo(#"{"type":"Point","coordinates":[0.00001,0]}"#), compass: nil)
        XCTAssertTrue(state.arrived)
    }

    func testARoughFixIsFlaggedWhenItIsWorseThanHalfTheDistance() {
        let near = NavigationState.make(fix: fix(accuracy: 60, at: 1000), nowElapsedMs: 1100, geometry: geo(#"{"type":"Point","coordinates":[0.001,0]}"#), compass: 0)
        XCTAssertTrue(near.rough)
        let fine = NavigationState.make(fix: fix(accuracy: 5, at: 1000), nowElapsedMs: 1100, geometry: geo(#"{"type":"Point","coordinates":[0.001,0]}"#), compass: 0)
        XCTAssertFalse(fine.rough)
    }

    func testOnlyAFeatureWithAShapeCanBeNavigatedTo() {
        var d = FeatureDetails(globalId: "g", title: "t", subtitle: "s", coordinates: nil, fields: [], queued: false)
        XCTAssertFalse(d.canNavigate)
        d.geometry = geo(#"{"type":"Point","coordinates":[1,2]}"#)
        XCTAssertTrue(d.canNavigate)
    }
}
