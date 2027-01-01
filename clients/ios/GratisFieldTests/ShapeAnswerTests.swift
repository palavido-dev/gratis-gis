// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class ShapeAnswerTests: XCTestCase {
    private let a = LatLon(lat: 40.0, lon: -100.0)
    private let b = LatLon(lat: 40.001, lon: -100.0)
    private let c = LatLon(lat: 40.001, lon: -99.999)

    func testOnlyPathAndAreaTypesDrawAShape() {
        XCTAssertEqual(ShapeAnswer.kind(of: "geotrace"), .line)
        XCTAssertEqual(ShapeAnswer.kind(of: "geoshape"), .polygon)
        XCTAssertNil(ShapeAnswer.kind(of: "geopoint"))
    }

    func testNothingIsAnsweredUnderTheMinimum() {
        XCTAssertNil(ShapeAnswer.answer(.line, [a]))
        XCTAssertNil(ShapeAnswer.answer(.polygon, [a, b]))
        XCTAssertEqual(ShapeAnswer.answer(.line, [a, b])?.objectValue?["type"]?.stringValue, "LineString")
    }

    func testAnAreaClosesItsRingAndComesBackWithoutTheClosingPoint() {
        let answer = ShapeAnswer.answer(.polygon, [a, b, c])
        guard case .object(let o)? = answer, case .array(let rings)? = o["coordinates"], case .array(let ring) = rings[0] else { return XCTFail("not a polygon") }
        XCTAssertEqual(ring.count, 4)
        XCTAssertEqual(ring.first, ring.last)
        XCTAssertEqual(ShapeAnswer.vertices(.polygon, answer), [a, b, c])
    }

    func testCoordinatesAreRoundedToSevenDecimals() {
        let answer = ShapeAnswer.answer(.line, [LatLon(lat: 40.123456789, lon: -100.987654321), b])
        let back = ShapeAnswer.vertices(.line, answer)
        XCTAssertEqual(back.first?.lon ?? 0, -100.9876543, accuracy: 1e-12)
        XCTAssertEqual(back.first?.lat ?? 0, 40.1234568, accuracy: 1e-12)
    }

    func testAShapeOfTheOtherKindOrWithAHoleReadsAsNothing() {
        let line = ShapeAnswer.answer(.line, [a, b])
        XCTAssertTrue(ShapeAnswer.vertices(.polygon, line).isEmpty)
        func pos(_ p: LatLon) -> JSONValue { .array([.number(p.lon), .number(p.lat)]) }
        let ring: JSONValue = .array([a, b, c, a].map(pos))
        let withHole: JSONValue = .object(["type": .string("Polygon"), "coordinates": .array([ring, ring])])
        XCTAssertTrue(ShapeAnswer.vertices(.polygon, withHole).isEmpty)
    }

    func testTheMeasureIsInThePersonsUnits() {
        XCTAssertEqual(ShapeAnswer.measure(.line, [a, b], locale: Locale(identifier: "de_DE")), "111 m")
        XCTAssertEqual(ShapeAnswer.measure(.line, [a, b], locale: Locale(identifier: "en_US")), "365 ft")
        XCTAssertNil(ShapeAnswer.measure(.polygon, [a, b]))
    }

    func testThereIsNoRoomPastTheCap() {
        XCTAssertTrue(ShapeAnswer.hasRoom(Array(repeating: a, count: ShapeAnswer.maxVertices - 1)))
        XCTAssertFalse(ShapeAnswer.hasRoom(Array(repeating: a, count: ShapeAnswer.maxVertices)))
    }

    func testAnAreaThatCrossesItselfIsFoundAndTheOvershootCanBeTakenOff() {
        func pt(_ lat: Double, _ lon: Double) -> LatLon { LatLon(lat: lat, lon: lon) }
        let square = [pt(0, 0), pt(0, 2), pt(2, 2), pt(2, 0)]
        XCTAssertFalse(ShapeAnswer.crossesItself(.polygon, square))
        XCTAssertNil(ShapeAnswer.withoutCrossing(.polygon, square))
        let bowTie = [pt(0, 0), pt(2, 2), pt(2, 0), pt(0, 2)]
        XCTAssertTrue(ShapeAnswer.crossesItself(.polygon, bowTie))
        // Walking back past the start crosses the first side; dropping the last point puts it right.
        let overshoot = square + [pt(-1, 1)]
        XCTAssertTrue(ShapeAnswer.crossesItself(.polygon, overshoot))
        XCTAssertEqual(ShapeAnswer.withoutCrossing(.polygon, overshoot), square)
        // A path may cross itself.
        XCTAssertFalse(ShapeAnswer.crossesItself(.line, bowTie))
    }

    func testASideThatDoublesBackAndAnOutlineWithNoAreaAreFoundLikeThePortalDoes() {
        func pt(_ lat: Double, _ lon: Double) -> LatLon { LatLon(lat: lat, lon: lon) }
        // The third corner goes back along the side just drawn.
        XCTAssertTrue(ShapeAnswer.crossesItself(.polygon, [pt(0, 0), pt(0, 2), pt(0, 1)]))
        // Corners on one line enclose nothing.
        XCTAssertTrue(ShapeAnswer.enclosesNothing(.polygon, [pt(0, 0), pt(0, 1), pt(0, 2)]))
        let triangle = [pt(0, 0), pt(0, 2), pt(2, 0)]
        XCTAssertFalse(ShapeAnswer.crossesItself(.polygon, triangle))
        XCTAssertFalse(ShapeAnswer.enclosesNothing(.polygon, triangle))
    }
}
