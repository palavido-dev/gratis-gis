// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

private struct StubGeometry: GeometryChecking {
    var problems: [GeometryProblem] = []
    func validate(_ geometry: JSONValue, kind: GeometryKind) async throws -> [GeometryProblem] { problems }
}

@MainActor
final class MoveModelTests: XCTestCase {
    private func line() -> VertexEdit? {
        VertexEdit.of(JSONValue.parse(#"{"type":"LineString","coordinates":[[-117.0,34.0],[-117.1,34.1],[-117.2,34.2]]}"#))
    }

    private func nums(_ v: JSONValue?) -> [Double] {
        let list: [JSONValue] = v?.arrayValue ?? []
        return list.compactMap { $0.doubleValue }
    }

    private func point() -> VertexEdit? {
        VertexEdit.of(JSONValue.parse(#"{"type":"Point","coordinates":[-117.0,34.0]}"#))
    }

    func testAPointMovesToTheCrosshairWithoutPicking() async throws {
        let m = MoveModel(edit: try XCTUnwrap(point()), geometry: StubGeometry())
        XCTAssertFalse(m.changed)
        m.moveHere(at: LatLon(lat: 34.5, lon: -117.5))
        XCTAssertTrue(m.changed)
        let shape = await m.finish()
        XCTAssertEqual(nums(shape?["coordinates"]), [-117.5, 34.5])
    }

    func testALinePicksTheNearestVertexThenMovesItAndLetsGo() throws {
        let m = MoveModel(edit: try XCTUnwrap(line()), geometry: StubGeometry())
        m.pick(at: LatLon(lat: 34.11, lon: -117.09))
        XCTAssertEqual(m.edit.selected, 1)
        m.moveHere(at: LatLon(lat: 35, lon: -118))
        XCTAssertEqual(m.edit.vertices[1], LatLon(lat: 35, lon: -118))
        XCTAssertEqual(m.edit.selected, 1)
        m.pick(at: LatLon(lat: 34.2, lon: -117.2))
        XCTAssertEqual(m.edit.selected, 2)
    }

    func testMyLocationNeedsAFreshFix() throws {
        let m = MoveModel(edit: try XCTUnwrap(point()), geometry: StubGeometry())
        m.moveToFix(nil)
        XCTAssertTrue(m.noFix)
        XCTAssertFalse(m.changed)
        m.moveToFix(GpsFix(lat: 35, lon: -118, accuracyM: 4, fixAtMs: 1, elapsedMs: GpsFix.nowElapsedMs()))
        XCTAssertFalse(m.noFix)
        XCTAssertEqual(m.edit.vertices, [LatLon(lat: 35, lon: -118)])
        let stale = GpsFix(lat: 36, lon: -119, accuracyM: 4, fixAtMs: 1, elapsedMs: GpsFix.nowElapsedMs() - 60_000)
        m.moveToFix(stale)
        XCTAssertTrue(m.noFix)
        XCTAssertEqual(m.edit.vertices, [LatLon(lat: 35, lon: -118)])
    }

    func testMovingWithNothingPickedChangesNothing() throws {
        let m = MoveModel(edit: try XCTUnwrap(line()), geometry: StubGeometry())
        m.moveHere(at: LatLon(lat: 35, lon: -118))
        XCTAssertFalse(m.changed)
    }

    func testNoMapCentreIsNoted() throws {
        let m = MoveModel(edit: try XCTUnwrap(point()), geometry: StubGeometry())
        m.moveHere(at: nil)
        XCTAssertTrue(m.noCenter)
        XCTAssertFalse(m.changed)
    }

    func testStartOverRestoresTheShape() throws {
        let m = MoveModel(edit: try XCTUnwrap(point()), geometry: StubGeometry())
        m.moveHere(at: LatLon(lat: 1, lon: 2))
        m.startOver()
        XCTAssertFalse(m.changed)
    }

    func testAShapeTheEngineRefusesIsNotHandedBack() async throws {
        let bad = GeometryProblem(code: "self-intersection", need: nil, have: nil)
        let m = MoveModel(edit: try XCTUnwrap(line()), geometry: StubGeometry(problems: [bad]))
        m.pick(at: LatLon(lat: 34.2, lon: -117.2))
        m.moveHere(at: LatLon(lat: 0, lon: 0))
        let shape = await m.finish()
        XCTAssertNil(shape)
        XCTAssertEqual(m.problems, [bad])
    }

    func testAnUnchangedShapeIsNotSaved() async throws {
        let m = MoveModel(edit: try XCTUnwrap(point()), geometry: StubGeometry())
        let shape = await m.finish()
        XCTAssertNil(shape)
    }

    func testTheSketchRingsThePickedVertexOnly() throws {
        let json = CaptureSketch.moving(.line, try XCTUnwrap(line()).vertices, picked: 1)
        let features: [JSONValue] = JSONValue.parse(json)?["features"]?.arrayValue ?? []
        let ringed = features.filter { $0["properties"]?["last"]?.boolValue == true }
        XCTAssertEqual(ringed.count, 1)
        XCTAssertEqual(nums(ringed.first?["geometry"]?["coordinates"]), [-117.1, 34.1])
        let bare = CaptureSketch.moving(.line, try XCTUnwrap(line()).vertices, picked: nil)
        let none: [JSONValue] = JSONValue.parse(bare)?["features"]?.arrayValue ?? []
        XCTAssertTrue(none.allSatisfy { $0["properties"]?["last"]?.boolValue != true })
    }

    func testAMovedShapeReplacesTheStoredOneOnTheMap() throws {
        let stored = #"{"type":"Feature","id":"a","geometry":{"type":"Point","coordinates":[1,2]},"properties":{"x":1}}"#
        let moved = MapRepository.withGeometry(stored, JSONValue.parse(#"{"type":"Point","coordinates":[3,4]}"#))
        XCTAssertEqual(nums(JSONValue.parse(moved)?["geometry"]?["coordinates"]), [3, 4])
        XCTAssertEqual(JSONValue.parse(moved)?["properties"]?["x"]?.doubleValue, 1)
        XCTAssertEqual(MapRepository.withGeometry(stored, nil), stored)
    }

    func testOnlySimpleShapesCanBeMoved() {
        XCTAssertNil(VertexEdit.of(JSONValue.parse(#"{"type":"MultiPoint","coordinates":[[1,2]]}"#)))
    }
}
