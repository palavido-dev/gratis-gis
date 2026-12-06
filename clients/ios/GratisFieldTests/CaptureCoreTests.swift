// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class CaptureCoreTests: XCTestCase {
    private let us = Locale(identifier: "en_US")
    private let metric = Locale(identifier: "en_GB")

    private func ll(_ lat: Double, _ lon: Double) -> LatLon { LatLon(lat: lat, lon: lon) }

    // MARK: geometries

    func testAPolygonRingIsClosedOnTheWayOutAndOpenOnTheWayIn() throws {
        let open = [ll(1, 1), ll(1, 2), ll(2, 2)]
        let gj = try XCTUnwrap(Geometries.geoJSON(.polygon, open))
        guard case .object(let o) = gj, case .array(let rings)? = o["coordinates"], case .array(let ring) = rings[0] else { return XCTFail("shape") }
        XCTAssertEqual(ring.count, 4)
        XCTAssertEqual(ring.first, ring.last)
        XCTAssertEqual(Geometries.vertices(of: gj), open)
        let again = try XCTUnwrap(Geometries.geoJSON(.polygon, open + [open[0]]))
        XCTAssertEqual(again, gj, "an already closed ring is not closed twice")
    }

    func testAPointUsesTheLastVertexAndNothingGivesNothing() {
        XCTAssertEqual(Geometries.vertices(of: Geometries.geoJSON(.point, [ll(1, 1), ll(3, 4)])), [ll(3, 4)])
        XCTAssertNil(Geometries.geoJSON(.line, []))
        XCTAssertEqual(Geometries.vertices(of: .null), [])
    }

    func testCoordinatesAreLongitudeFirst() {
        guard case .object(let o)? = Geometries.geoJSON(.point, [ll(33.5, -117.2)]) else { return XCTFail("shape") }
        XCTAssertEqual(o["coordinates"], .array([.number(-117.2), .number(33.5)]))
    }

    func testTheEngineChecksAShapeFitToSave() async throws {
        let check = FieldEngineGeometry(engine: try FieldEngine.load(from: Bundle(for: FieldEngine.self)))
        let good = try await check.validate(Geometries.geoJSON(.line, [ll(1, 1), ll(1, 2)])!, kind: .line)
        XCTAssertEqual(good, [])
        let tooShort = try await check.validate(Geometries.geoJSON(.line, [ll(1, 1)])!, kind: .line)
        XCTAssertFalse(tooShort.isEmpty, "a line needs two vertices")
        let wrongKind = try await check.validate(Geometries.geoJSON(.point, [ll(1, 1)])!, kind: .polygon)
        XCTAssertFalse(wrongKind.isEmpty)
    }

    // MARK: vertex editing

    func testOnlyASingleRingPolygonAndPlainLinesAndPointsCanBeEdited() {
        let multi = JSONValue.parse(#"{"type":"MultiPoint","coordinates":[[1,2]]}"#)
        XCTAssertNil(VertexEdit.of(multi))
        let holes = JSONValue.parse(#"{"type":"Polygon","coordinates":[[[0,0],[0,1],[1,1],[0,0]],[[0,0],[0,1],[1,1],[0,0]]]}"#)
        XCTAssertNil(VertexEdit.of(holes))
        XCTAssertEqual(VertexEdit.of(JSONValue.parse(#"{"type":"Point","coordinates":[2,1]}"#))?.selected, 0)
        XCTAssertNil(VertexEdit.of(JSONValue.parse(#"{"type":"LineString","coordinates":[[2,1]]}"#)), "a line needs two")
    }

    func testMovingThePickedVertexChangesOnlyThatOneAndResetGoesBack() throws {
        var e = try XCTUnwrap(VertexEdit.of(Geometries.geoJSON(.line, [ll(0, 0), ll(0, 1), ll(0, 2)])))
        XCTAssertEqual(e.movingSelected(to: ll(9, 9)), e, "nothing picked, nothing moves")
        XCTAssertEqual(e.nearest(to: ll(0, 1.1)), 1)
        e = e.selecting(1).movingSelected(to: ll(5, 5))
        XCTAssertEqual(e.vertices, [ll(0, 0), ll(5, 5), ll(0, 2)])
        XCTAssertTrue(e.changed)
        XCTAssertFalse(e.reset().changed)
        XCTAssertNil(e.selecting(7).selected, "an index that is not a vertex picks nothing")
    }

    func testAPolygonEditKeepsItsRingOpenAndWritesItClosed() throws {
        let e = try XCTUnwrap(VertexEdit.of(Geometries.geoJSON(.polygon, [ll(0, 0), ll(0, 1), ll(1, 1)])))
        XCTAssertEqual(e.vertices.count, 3)
        XCTAssertEqual(Geometries.vertices(of: e.geoJSON).count, 3)
    }

    // MARK: measuring

    func testLengthAndAreaOfAKnownShape() {
        // One degree of latitude is about 111.2 km.
        XCTAssertEqual(Measure.lengthMetres([ll(0, 0), ll(1, 0)]), 111_195, accuracy: 100)
        // A square of 0.001 degrees at the equator is about 111 m on a side.
        let sq = [ll(0, 0), ll(0, 0.001), ll(0.001, 0.001), ll(0.001, 0)]
        XCTAssertEqual(Measure.areaSquareMetres(sq), 12_364, accuracy: 100)
        XCTAssertEqual(Measure.areaSquareMetres([ll(0, 0), ll(1, 1)]), 0)
    }

    func testUnitsFollowTheLocaleLikeThePortal() {
        XCTAssertEqual(Measure.formatLength(850, locale: metric), "850 m")
        XCTAssertEqual(Measure.formatLength(1240, locale: metric), "1.24 km")
        XCTAssertEqual(Measure.formatLength(100, locale: us), "328 ft")
        XCTAssertEqual(Measure.formatLength(1609.344, locale: us), "1.00 mi")
        XCTAssertEqual(Measure.formatArea(420, locale: metric), "420 m²")
        XCTAssertEqual(Measure.formatArea(12_500, locale: metric), "1.25 ha")
        XCTAssertEqual(Measure.formatArea(4046.8564224, locale: us), "1.00 ac")
        XCTAssertTrue(Measure.isImperial(Locale(identifier: "en_US")))
        XCTAssertFalse(Measure.isImperial(Locale(identifier: "fr_FR")))
    }

    func testTheBarSaysNothingForAPointOrTooFewVertices() {
        XCTAssertNil(Measure.describe(.point, [ll(0, 0)], locale: metric))
        XCTAssertNil(Measure.describe(.line, [ll(0, 0)], locale: metric))
        XCTAssertNil(Measure.describe(.polygon, [ll(0, 0), ll(0, 1)], locale: metric))
        XCTAssertNotNil(Measure.describe(.line, [ll(0, 0), ll(0, 0.001)], locale: metric))
    }

    func testARefusalWithNoCodeStillRefuses() async throws {
        // The engine answering "not ok" with problems that carry no code must not read as fit to save.
        let check = FieldEngineGeometry(engine: try FieldEngine.load(from: Bundle(for: FieldEngine.self)))
        let notAShape = try await check.validate(.object(["type": .string("Point"), "coordinates": .array([])]), kind: .point)
        XCTAssertFalse(notAShape.isEmpty)
    }

    func testOneBadPositionDoesNotHideTheRest() {
        let g = JSONValue.parse(#"{"type":"LineString","coordinates":[[1,2],["x"],[3,4]]}"#)
        XCTAssertEqual(Geometries.vertices(of: g), [ll(2, 1), ll(4, 3)])
    }

    func testRoundingIsHalfUpLikeAndroid() {
        XCTAssertEqual(Measure.formatLength(0.5, locale: metric), "1 m")
        XCTAssertEqual(Measure.formatLength(2.5, locale: metric), "3 m")
    }
}

final class CaptureSketchTests: XCTestCase {
    private func ll(_ lat: Double, _ lon: Double) -> LatLon { LatLon(lat: lat, lon: lon) }

    private func kinds(_ json: String) -> [String] {
        guard case .object(let o)? = JSONValue.parse(json), case .array(let fs)? = o["features"] else { return [] }
        return fs.compactMap { $0["geometry"]?["type"]?.stringValue }
    }

    func testNothingPlacedDrawsNothing() {
        XCTAssertEqual(kinds(CaptureSketch.geoJSON(.line, [])), [])
    }

    func testALineDrawsItsOutlineOnceItHasTwoVerticesAndADotPerVertex() {
        XCTAssertEqual(kinds(CaptureSketch.geoJSON(.line, [ll(0, 0)])), ["Point"])
        XCTAssertEqual(kinds(CaptureSketch.geoJSON(.line, [ll(0, 0), ll(0, 1)])), ["LineString", "Point", "Point"])
    }

    func testAPolygonDrawsALineThenTheFilledRing() {
        XCTAssertEqual(kinds(CaptureSketch.geoJSON(.polygon, [ll(0, 0), ll(0, 1)])), ["LineString", "Point", "Point"])
        XCTAssertEqual(kinds(CaptureSketch.geoJSON(.polygon, [ll(0, 0), ll(0, 1), ll(1, 1)])), ["Polygon", "Point", "Point", "Point"])
    }

    func testAPointDrawsOneDotMarkedLast() {
        let json = CaptureSketch.geoJSON(.point, [ll(1, 2)])
        guard case .object(let o)? = JSONValue.parse(json), case .array(let fs)? = o["features"] else { return XCTFail("shape") }
        XCTAssertEqual(fs.count, 1)
        XCTAssertEqual(fs[0]["properties"]?["last"], .bool(true))
    }
}
