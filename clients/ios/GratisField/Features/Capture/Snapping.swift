// SPDX-License-Identifier: AGPL-3.0-or-later
import CoreGraphics
import Foundation

/// Snapping the placement pin to what is drawn on the map, as Android does (`Snapping.kt`) and the web field app does:
/// the nearest vertex within a pixel radius wins; failing that, the nearest point on an edge. The geometry comes from the
/// features the map has rendered, so the snap is exact to the screen pixel, not to the stored double.
enum Snapping {
    /// Radius in points within which the pin snaps. Android uses 12 dp and the web 12 px.
    static let radius: CGFloat = 12

    /// Decimal places a placed or snapped coordinate is rounded to, as the web's DRAW_COORD_PRECISION.
    static let coordPrecision = 9

    /// The vertices and edges of one rendered feature.
    struct Shape: Equatable {
        var vertices: [LatLon]
        var edges: [Edge]
    }

    struct Edge: Equatable {
        var a: LatLon
        var b: LatLon
    }

    enum Kind: Equatable { case vertex, edge }

    struct Hit: Equatable {
        var position: LatLon
        var kind: Kind
    }

    /// `v` rounded to `coordPrecision` places, so a vertex snapped back onto another is the same coordinate.
    static func round(_ v: LatLon) -> LatLon {
        let f = pow(10.0, Double(coordPrecision))
        return LatLon(lat: (v.lat * f).rounded() / f, lon: (v.lon * f).rounded() / f)
    }

    /// What the pin can snap to on a line or polygon still being drawn: every vertex but the last, and every edge but
    /// the last one. The pin sits on the last vertex right after it is added, and a repeat vertex adds nothing. Nil
    /// when there is nothing to snap to yet.
    static func drawingShape(_ vertices: [LatLon]) -> Shape? {
        let earlier = Array(vertices.dropLast())
        guard !earlier.isEmpty else { return nil }
        let edges = earlier.count < 2 ? [] : (1..<earlier.count).map { Edge(a: earlier[$0 - 1], b: earlier[$0]) }
        return Shape(vertices: earlier, edges: edges)
    }

    /// The parts of every geometry in `geometryJson` (a GeoJSON geometry or a Feature holding one). Nil when there is none.
    static func shape(ofGeoJSON text: String) -> Shape? {
        guard let data = text.data(using: .utf8),
              let root = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { return nil }
        let g = (root["geometry"] as? [String: Any]) ?? root
        var vertices: [LatLon] = []
        var edges: [Edge] = []
        collect(g, &vertices, &edges)
        return vertices.isEmpty ? nil : Shape(vertices: vertices, edges: edges)
    }

    private static func position(_ e: Any?) -> LatLon? {
        guard let a = e as? [Any], a.count >= 2,
              let lon = (a[0] as? NSNumber)?.doubleValue, let lat = (a[1] as? NSNumber)?.doubleValue else { return nil }
        return LatLon(lat: lat, lon: lon)
    }

    private static func collect(_ g: [String: Any], _ vertices: inout [LatLon], _ edges: inout [Edge]) {
        func path(_ e: Any?, _ vertices: inout [LatLon], _ edges: inout [Edge]) {
            let pts = (e as? [Any])?.compactMap(position) ?? []
            vertices += pts
            if pts.count > 1 { for i in 1..<pts.count { edges.append(Edge(a: pts[i - 1], b: pts[i])) } }
        }
        let c = g["coordinates"]
        switch g["type"] as? String {
        case "Point": if let p = position(c) { vertices.append(p) }
        case "MultiPoint": vertices += (c as? [Any])?.compactMap(position) ?? []
        case "LineString": path(c, &vertices, &edges)
        case "MultiLineString", "Polygon": for part in (c as? [Any]) ?? [] { path(part, &vertices, &edges) }
        case "MultiPolygon":
            for poly in (c as? [Any]) ?? [] { for ring in (poly as? [Any]) ?? [] { path(ring, &vertices, &edges) } }
        case "GeometryCollection":
            for sub in (g["geometries"] as? [Any]) ?? [] { if let o = sub as? [String: Any] { collect(o, &vertices, &edges) } }
        default: break
        }
    }

    /// Where a pin at screen point `at` snaps among `shapes`, or nil when nothing is within `radius`. `project` and
    /// `unproject` convert between a place and screen points.
    static func nearest(
        at: CGPoint,
        shapes: [Shape],
        radius: CGFloat = Snapping.radius,
        project: (LatLon) -> CGPoint,
        unproject: (CGPoint) -> LatLon
    ) -> Hit? {
        var best: LatLon?
        var bestD = Double(radius)
        for s in shapes {
            for v in s.vertices {
                let p = project(v)
                let d = hypot(Double(p.x - at.x), Double(p.y - at.y))
                if d <= bestD { bestD = d; best = v }
            }
        }
        if let best { return Hit(position: best, kind: .vertex) }

        var bestEdge: CGPoint?
        bestD = Double(radius)
        for s in shapes {
            for e in s.edges {
                let a = project(e.a), b = project(e.b)
                let dx = b.x - a.x, dy = b.y - a.y
                let len2 = dx * dx + dy * dy
                let t: CGFloat = len2 == 0 ? 0 : min(1, max(0, ((at.x - a.x) * dx + (at.y - a.y) * dy) / len2))
                let q = CGPoint(x: a.x + t * dx, y: a.y + t * dy)
                let d = hypot(Double(q.x - at.x), Double(q.y - at.y))
                if d <= bestD { bestD = d; bestEdge = q }
            }
        }
        return bestEdge.map { Hit(position: unproject($0), kind: .edge) }
    }
}
