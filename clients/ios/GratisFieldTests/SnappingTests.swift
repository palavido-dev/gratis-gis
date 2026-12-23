// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class SnappingTests: XCTestCase {
    /// A flat map: one degree is 100 points, so a point at (lat, lon) sits at (lon * 100, -lat * 100).
    private func project(_ p: LatLon) -> CGPoint { CGPoint(x: p.lon * 100, y: -p.lat * 100) }
    private func unproject(_ pt: CGPoint) -> LatLon { LatLon(lat: -Double(pt.y) / 100, lon: Double(pt.x) / 100) }

    private func hit(_ at: CGPoint, _ shapes: [Snapping.Shape], radius: CGFloat = 12) -> Snapping.Hit? {
        Snapping.nearest(at: at, shapes: shapes, radius: radius, project: project, unproject: unproject)
    }

    func testVertexWithinRadiusWins() {
        let s = Snapping.shape(ofGeoJSON: #"{"type":"LineString","coordinates":[[0,0],[1,0]]}"#)!
        let h = hit(CGPoint(x: 5, y: 3), [s])
        XCTAssertEqual(h?.kind, .vertex)
        XCTAssertEqual(h?.position, LatLon(lat: 0, lon: 0))
    }

    func testEdgeWhenNoVertexIsClose() {
        let s = Snapping.shape(ofGeoJSON: #"{"type":"LineString","coordinates":[[0,0],[1,0]]}"#)!
        let h = hit(CGPoint(x: 50, y: 4), [s])
        XCTAssertEqual(h?.kind, .edge)
        XCTAssertEqual(h?.position.lon ?? 0, 0.5, accuracy: 1e-9)
        XCTAssertEqual(h?.position.lat ?? 1, 0, accuracy: 1e-9)
    }

    func testNothingOutsideRadius() {
        let s = Snapping.shape(ofGeoJSON: #"{"type":"LineString","coordinates":[[0,0],[1,0]]}"#)!
        XCTAssertNil(hit(CGPoint(x: 50, y: 30), [s]))
    }

    func testFeatureWrapperAndPolygonRings() {
        let s = Snapping.shape(ofGeoJSON: #"{"type":"Feature","geometry":{"type":"Polygon","coordinates":[[[0,0],[1,0],[1,1],[0,0]]]}}"#)
        XCTAssertEqual(s?.vertices.count, 4)
        XCTAssertEqual(s?.edges.count, 3)
    }

    func testPointAndBadInput() {
        XCTAssertEqual(Snapping.shape(ofGeoJSON: #"{"type":"Point","coordinates":[2,3]}"#)?.vertices, [LatLon(lat: 3, lon: 2)])
        XCTAssertNil(Snapping.shape(ofGeoJSON: "not json"))
        XCTAssertNil(Snapping.shape(ofGeoJSON: #"{"type":"LineString","coordinates":[]}"#))
    }

    func testDrawingShapeLeavesOutLastVertexAndEdge() {
        let a = LatLon(lat: 0, lon: 0), b = LatLon(lat: 0, lon: 1), c = LatLon(lat: 1, lon: 1)
        XCTAssertNil(Snapping.drawingShape([]))
        XCTAssertNil(Snapping.drawingShape([a]))
        let two = Snapping.drawingShape([a, b])
        XCTAssertEqual(two?.vertices, [a])
        XCTAssertEqual(two?.edges, [])
        let three = Snapping.drawingShape([a, b, c])
        XCTAssertEqual(three?.vertices, [a, b])
        XCTAssertEqual(three?.edges, [Snapping.Edge(a: a, b: b)])
    }

    func testRoundingToNinePlaces() {
        let r = Snapping.round(LatLon(lat: 1.23456789012, lon: -2.00000000049))
        XCTAssertEqual(r.lat, 1.23456789, accuracy: 1e-12)
        XCTAssertEqual(r.lon, -2.0, accuracy: 1e-12)
    }
}
