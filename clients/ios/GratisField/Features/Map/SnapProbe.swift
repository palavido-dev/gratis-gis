// SPDX-License-Identifier: AGPL-3.0-or-later
import CoreGraphics
import Foundation
import MapLibre

/// Asks the map what the placing pin would snap to. Held by the map screen and handed to the capture overlay; the map
/// view fills it in. Reads the features the map has rendered under the pin (visible layers only) plus the shape being
/// drawn, which no layer shows yet.
final class SnapProbe {
    weak var view: MLNMapView?
    /// Style layer ids of the layers that are switched on.
    var layerIds: Set<String> = []

    /// Where `position` (the middle of the map) would snap, or nil.
    func hit(at position: LatLon, drawing: Snapping.Shape?) -> Snapping.Hit? {
        guard let view, view.bounds.width > 0 else { return nil }
        let radius = Snapping.radius
        let at = view.convert(CLLocationCoordinate2D(latitude: position.lat, longitude: position.lon), toPointTo: view)
        var shapes: [Snapping.Shape] = []
        if !layerIds.isEmpty {
            let box = CGRect(x: at.x - radius, y: at.y - radius, width: radius * 2, height: radius * 2)
            for f in view.visibleFeatures(in: box, styleLayerIdentifiers: layerIds) {
                if let s = Self.shape(of: f) { shapes.append(s) }
            }
        }
        if let drawing { shapes.append(drawing) }
        guard !shapes.isEmpty else { return nil }
        return Snapping.nearest(
            at: at, shapes: shapes, radius: radius,
            project: { p in view.convert(CLLocationCoordinate2D(latitude: p.lat, longitude: p.lon), toPointTo: view) },
            unproject: { pt in
                let c = view.convert(pt, toCoordinateFrom: view)
                return LatLon(lat: c.latitude, lon: c.longitude)
            })
    }

    /// The pin's place for a commit: rounded like a snap, and moved onto the nearest drawn vertex or edge when
    /// `enabled` and one is close. Rounding the unsnapped pin too means a vertex snapped onto later is the same
    /// coordinate, not one a few nanodegrees off.
    func snapped(_ position: LatLon?, enabled: Bool, drawing: Snapping.Shape?) -> LatLon? {
        guard let position else { return nil }
        guard enabled else { return Snapping.round(position) }
        return Snapping.round(hit(at: position, drawing: drawing)?.position ?? position)
    }

    static func shape(of feature: MLNFeature) -> Snapping.Shape? {
        var vertices: [LatLon] = []
        var edges: [Snapping.Edge] = []
        collect(feature as? MLNShape, &vertices, &edges)
        return vertices.isEmpty ? nil : Snapping.Shape(vertices: vertices, edges: edges)
    }

    private static func collect(_ shape: MLNShape?, _ vertices: inout [LatLon], _ edges: inout [Snapping.Edge]) {
        guard let shape else { return }
        func path(_ m: MLNMultiPoint, _ vertices: inout [LatLon], _ edges: inout [Snapping.Edge], closed: Bool = false) {
            let n = Int(m.pointCount)
            guard n > 0 else { return }
            var coords = [CLLocationCoordinate2D](repeating: CLLocationCoordinate2D(), count: n)
            m.getCoordinates(&coords, range: NSRange(location: 0, length: n))
            let pts = coords.map { LatLon(lat: $0.latitude, lon: $0.longitude) }
            vertices += pts
            if pts.count > 1 { for i in 1..<pts.count { edges.append(Snapping.Edge(a: pts[i - 1], b: pts[i])) } }
            // A ring that comes back open still has its closing edge.
            if closed, pts.count > 2, let first = pts.first, let last = pts.last, first != last { edges.append(Snapping.Edge(a: last, b: first)) }
        }
        switch shape {
        case let p as MLNPolygon:
            path(p, &vertices, &edges, closed: true)
            for hole in p.interiorPolygons ?? [] { path(hole, &vertices, &edges, closed: true) }
        case let l as MLNPolyline:
            path(l, &vertices, &edges)
        case let m as MLNMultiPoint:
            path(m, &vertices, &edges)
        case let mp as MLNMultiPolygon:
            for p in mp.polygons { collect(p, &vertices, &edges) }
        case let ml as MLNMultiPolyline:
            for l in ml.polylines { collect(l, &vertices, &edges) }
        case let c as MLNShapeCollection:
            for s in c.shapes { collect(s, &vertices, &edges) }
        case let pt as MLNPointAnnotation:
            vertices.append(LatLon(lat: pt.coordinate.latitude, lon: pt.coordinate.longitude))
        default:
            let c = shape.coordinate
            if CLLocationCoordinate2DIsValid(c) { vertices.append(LatLon(lat: c.latitude, lon: c.longitude)) }
        }
    }
}
