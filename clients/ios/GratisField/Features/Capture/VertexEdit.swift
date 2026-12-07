// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The vertices of an existing feature while one of them is moved: the list, which one is picked, and the
/// geometry that results. No rule about whether the result may be saved lives here; the engine owns that.
/// A polygon's ring is held without its closing vertex and closed again on the way out. Mirrors Android's
/// `VertexEdit`.
struct VertexEdit: Equatable {
    var kind: GeometryKind
    var vertices: [LatLon]
    /// What the shape was when editing began, for "start over".
    var original: [LatLon]
    var selected: Int?

    /// The vertex nearest `center`, by ground distance, or nil for a shape with none.
    func nearest(to center: LatLon) -> Int? {
        vertices.indices.min { Self.groundMetresSquared(vertices[$0], center) < Self.groundMetresSquared(vertices[$1], center) }
    }

    func selecting(_ index: Int?) -> VertexEdit {
        var copy = self
        copy.selected = index.flatMap { vertices.indices.contains($0) ? $0 : nil }
        return copy
    }

    /// Move the picked vertex to `to`; nothing happens with none picked.
    func movingSelected(to: LatLon) -> VertexEdit {
        guard let i = selected, vertices.indices.contains(i) else { return self }
        var copy = self
        copy.vertices[i] = to
        return copy
    }

    func reset() -> VertexEdit {
        var copy = self
        copy.vertices = original
        copy.selected = kind == .point ? 0 : nil
        return copy
    }

    var changed: Bool { vertices != original }

    /// The GeoJSON geometry for the vertices as they are now.
    var geoJSON: JSONValue? { Geometries.geoJSON(kind, vertices) }

    /// Reads a Point, LineString or single-ring Polygon. Nil for anything else (a multi-part shape, a polygon
    /// with holes): moving a vertex of those would lose a part, so they are not edited here.
    static func of(_ geometry: JSONValue?) -> VertexEdit? {
        guard case .object(let o)? = geometry, let coords = o["coordinates"] else { return nil }
        switch o["type"]?.stringValue {
        case "Point":
            guard let p = Geometries.position(coords) else { return nil }
            return VertexEdit(kind: .point, vertices: [p], original: [p], selected: 0)
        case "LineString":
            guard let list = Geometries.positions(coords), list.count >= 2 else { return nil }
            return VertexEdit(kind: .line, vertices: list, original: list, selected: nil)
        case "Polygon":
            guard case .array(let rings) = coords, rings.count == 1, let ring = Geometries.positions(rings[0]) else { return nil }
            let open = ring.count > 1 && ring.first == ring.last ? Array(ring.dropLast()) : ring
            return open.count < 3 ? nil : VertexEdit(kind: .polygon, vertices: open, original: open, selected: nil)
        default:
            return nil
        }
    }

    /// Squared ground distance in metres, near enough for "which vertex is closest".
    static func groundMetresSquared(_ a: LatLon, _ b: LatLon) -> Double {
        let metresPerDegree = 111_320.0
        let dy = (a.lat - b.lat) * metresPerDegree
        let dx = (a.lon - b.lon) * metresPerDegree * cos(((a.lat + b.lat) / 2) * .pi / 180)
        return dx * dx + dy * dy
    }
}
