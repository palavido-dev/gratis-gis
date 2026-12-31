// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class BufferAnswerTests: XCTestCase {
    private let here = LatLon(lat: 35, lon: -80)

    func testReadsAStoredAnswerAndMakesOneWithoutWhatThePortalOwns() {
        let stored = JSONValue.object([
            "input": .object(["type": .string("Point"), "coordinates": .array([.number(-80.12345678), .number(35)])]),
            "distanceMeters": .number(250), "geometry": .object(["type": .string("Polygon")]),
        ])
        let read = BufferAnswer.read(stored)
        XCTAssertEqual(read, BufferAnswer.Buffer(point: LatLon(lat: 35, lon: -80.12345678), meters: 250))
        guard case .object(let made) = BufferAnswer.answer(read!) else { return XCTFail("not an object") }
        XCTAssertEqual(Set(made.keys), ["input", "distanceMeters"])
        XCTAssertEqual(made["distanceMeters"], JSONValue.number(250))
        XCTAssertEqual(made["input"], JSONValue.object(["type": .string("Point"), "coordinates": .array([.number(-80.1234568), .number(35)])]))
    }

    func testAnAnswerWithNoUsablePointOrDistanceReadsAsNothing() {
        XCTAssertNil(BufferAnswer.read(nil))
        XCTAssertNil(BufferAnswer.read(.string("x")))
        XCTAssertNil(BufferAnswer.read(.object(["input": .object(["type": .string("Point"), "coordinates": .array([.number(1), .number(2)])]), "distanceMeters": .number(0)])))
        XCTAssertNil(BufferAnswer.read(.object(["input": .object(["type": .string("LineString"), "coordinates": .array([])]), "distanceMeters": .number(5)])))
    }

    func testLimitsFollowTheQuestionAndThePortalsCap() {
        XCTAssertEqual(BufferAnswer.maxFor(nil), 100_000)
        XCTAssertEqual(BufferAnswer.maxFor(5000), 5000)
        XCTAssertEqual(BufferAnswer.maxFor(9_000_000), 100_000)
        XCTAssertEqual(BufferAnswer.startFor(nil, limit: 1000), 100)
        XCTAssertEqual(BufferAnswer.startFor(300, limit: 50), 50)
    }

    func testRefusesACircleAcrossTheDateLineOrAtAPole() {
        XCTAssertTrue(BufferAnswer.cannotDraw(LatLon(lat: 0, lon: 179.999), 5000))
        XCTAssertTrue(BufferAnswer.cannotDraw(LatLon(lat: 89.99, lon: 0), 5000))
        XCTAssertFalse(BufferAnswer.cannotDraw(here, 5000))
    }

    func testALockedDistanceIsTheDefaultWithinTheMaximum() {
        XCTAssertNil(BufferAnswer.lockedMeters(lock: false, defaultMeters: 250, questionMax: nil))
        XCTAssertEqual(BufferAnswer.lockedMeters(lock: true, defaultMeters: 250, questionMax: nil), 250)
        XCTAssertEqual(BufferAnswer.lockedMeters(lock: true, defaultMeters: nil, questionMax: nil), 100)
        XCTAssertEqual(BufferAnswer.lockedMeters(lock: true, defaultMeters: 900, questionMax: 300), 300)
    }

    func testPlacingAPointUsesTheFixedDistanceOrTheLoweredMaximumAndSaysSo() {
        XCTAssertEqual(BufferAnswer.placement(current: 900, locked: 250, limit: 1000), .init(meters: 250, note: .locked))
        XCTAssertEqual(BufferAnswer.placement(current: 250, locked: 250, limit: 1000), .init(meters: 250, note: nil))
        XCTAssertEqual(BufferAnswer.placement(current: 900, locked: nil, limit: 500), .init(meters: 500, note: .atMost))
        XCTAssertEqual(BufferAnswer.placement(current: 300, locked: nil, limit: 500), .init(meters: 300, note: nil))
    }

    func testATypedDistanceIsReadInMetresOrFeetAndPulledInWhenTooBigOrSmall() {
        XCTAssertEqual(BufferAnswer.parseDistance("100", imperial: true, limit: 5000), .init(meters: 30.5, clamped: false))
        XCTAssertEqual(BufferAnswer.parseDistance("2,5", imperial: false, limit: 5000), .init(meters: 2.5, clamped: false))
        XCTAssertEqual(BufferAnswer.parseDistance("9999", imperial: false, limit: 500), .init(meters: 500, clamped: true))
        XCTAssertEqual(BufferAnswer.parseDistance("0.2", imperial: false, limit: 500), .init(meters: 1, clamped: true))
        XCTAssertNil(BufferAnswer.parseDistance("", imperial: false, limit: 500))
        XCTAssertNil(BufferAnswer.parseDistance("abc", imperial: false, limit: 500))
        XCTAssertNil(BufferAnswer.parseDistance("-4", imperial: false, limit: 500))
    }

    func testTheSliderMapsBothWaysInTidySteps() {
        XCTAssertEqual(BufferAnswer.metersAt(0, limit: 10_000), 1)
        XCTAssertEqual(BufferAnswer.metersAt(1, limit: 10_000), 10_000)
        XCTAssertEqual(BufferAnswer.sliderOf(100, limit: 10_000), 0.5, accuracy: 0.0001)
        XCTAssertEqual(BufferAnswer.sliderOf(1, limit: 1), 1)
        let feet = BufferAnswer.metersAt(0.75, limit: 10_000, imperial: true) / 0.3048
        XCTAssertLessThan(abs(feet - (feet / 50).rounded() * 50), 0.4)
    }

    func testThePreviewIsASixtyFourSidedCircleAroundThePointAndTheSketchHasItsCentre() {
        let buffer = BufferAnswer.Buffer(point: here, meters: 1000)
        let ring = BufferAnswer.previewRing(buffer)
        XCTAssertEqual(ring.count, 64)
        XCTAssertTrue(ring.allSatisfy { abs($0.lat - 35) < 0.01 })
        XCTAssertTrue(BufferAnswer.sketchJSON(buffer).contains("Polygon"))
        XCTAssertEqual(BufferAnswer.sketchJSON(nil), CaptureSketch.empty)
    }

    func testTheBoxShowsWholeFeetOrMetresToATenth() {
        XCTAssertEqual(BufferAnswer.shown(100, imperial: true), "328")
        XCTAssertEqual(BufferAnswer.shown(100, imperial: false), "100")
        XCTAssertEqual(BufferAnswer.shown(2.5, imperial: false), "2.5")
    }

    func testALongitudeOutsideTheWorldIsBroughtBackIn() {
        XCTAssertEqual(ShapeAnswer.wrapLon(190), -170, accuracy: 1e-9)
        XCTAssertEqual(ShapeAnswer.wrapLon(-190), 170, accuracy: 1e-9)
        XCTAssertEqual(ShapeAnswer.wrapLon(180), 180)
        XCTAssertEqual(ShapeAnswer.wrapLon(45), 45)
        XCTAssertEqual(ShapeAnswer.wrapLon(550), -170, accuracy: 1e-9)
        guard case .object(let made) = BufferAnswer.answer(BufferAnswer.Buffer(point: LatLon(lat: 10, lon: 190), meters: 50)),
              case .object(let input)? = made["input"], case .array(let c)? = input["coordinates"], case .number(let lon) = c[0] else { return XCTFail("no answer") }
        XCTAssertEqual(lon, -170, accuracy: 1e-9)
    }
}
