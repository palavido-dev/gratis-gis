// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A path (geotrace) or an area (geoshape) answered on a form: the points the person put down, and the GeoJSON the answer
/// is made of. The same shape as the web form's answer (packages/form-schema map-answers.ts): a LineString, or a Polygon
/// with one ring that closes, coordinates rounded to seven decimals, at most `maxVertices` points. Mirrors Android's
/// `ShapeAnswer`.
enum ShapeAnswer {
    /// The most points a path or area holds (the portal refuses more).
    static let maxVertices = 2000

    /// The shape a question type draws, or nil for any other type.
    static func kind(of type: String) -> GeometryKind? {
        switch type {
        case "geotrace": return .line
        case "geoshape": return .polygon
        default: return nil
        }
    }

    /// Points needed before there is an answer: a line needs 2, an area 3.
    static func minVertices(_ kind: GeometryKind) -> Int { kind == .polygon ? 3 : 2 }

    /// The points of a stored answer in order, a polygon without its closing point. Empty for nothing, for a shape of the
    /// other kind, and for anything with a part this screen could not give back whole (a hole, several parts): the answer
    /// is then left as it is and shown, never rewritten.
    static func vertices(_ kind: GeometryKind, _ answer: JSONValue?) -> [LatLon] {
        guard let edit = VertexEdit.of(answer), edit.kind == kind else { return [] }
        return edit.vertices
    }

    /// The answer for `vertices`, or nil under the minimum (no answer yet). Coordinates are rounded to seven decimals.
    static func answer(_ kind: GeometryKind, _ vertices: [LatLon]) -> JSONValue? {
        guard vertices.count >= minVertices(kind) else { return nil }
        let rounded = vertices.prefix(maxVertices).map { LatLon(lat: round7($0.lat), lon: round7(wrapLon($0.lon))) }
        return Geometries.geoJSON(kind, Array(rounded))
    }

    /// "124 m" or "1.25 ha" for the line or area as it stands; nil below the minimum.
    static func measure(_ kind: GeometryKind, _ vertices: [LatLon], locale: Locale = .current) -> String? {
        vertices.count < minVertices(kind) ? nil : Measure.describe(kind, vertices, locale: locale)
    }

    /// Whether `vertices` can take one more point.
    static func hasRoom(_ vertices: [LatLon]) -> Bool { vertices.count < maxVertices }

    /// "12 points, 124 m" for an answer of a question of `type`, in the person's language and units; nil when the answer
    /// holds no shape this phone can read.
    static func describe(type: String, answer: JSONValue?, locale: Locale = .current) -> String? {
        guard let kind = kind(of: type) else { return nil }
        let points = vertices(kind, answer)
        if points.isEmpty { return nil }
        let count = String.localizedStringWithFormat(NSLocalizedString("shape_points", comment: ""), points.count)
        return measure(kind, points, locale: locale).map { "\(count), \($0)" } ?? count
    }

    /// Whether an area's outline crosses itself, the same test the portal applies (form-schema `polygonProblem`): two sides
    /// touch or cross, or a side doubles back over its neighbour. The closing side counts. A path may cross itself.
    static func crossesItself(_ kind: GeometryKind, _ vertices: [LatLon]) -> Bool {
        guard kind == .polygon, vertices.count >= 3 else { return false }
        let v = vertices.map { LatLon(lat: round7($0.lat), lon: round7($0.lon)) }
        let ring = v + [v[0]]
        let segs = ring.count - 1
        for i in 0..<segs {
            for j in (i + 1)..<segs {
                let adjacent = j == i + 1 || (i == 0 && j == segs - 1)
                if adjacent {
                    let shared = j == i + 1 ? ring[j] : ring[0]
                    let a = j == i + 1 ? ring[i] : ring[1]
                    let b = j == i + 1 ? ring[j + 1] : ring[segs - 1]
                    if adjacentOverlap(a, shared, b) { return true }
                    continue
                }
                if sidesTouch(ring[i], ring[i + 1], ring[j], ring[j + 1]) { return true }
            }
        }
        return false
    }

    /// Whether the corners of an area enclose nothing (all on one line), which the portal refuses.
    static func enclosesNothing(_ kind: GeometryKind, _ vertices: [LatLon]) -> Bool {
        guard kind == .polygon, vertices.count >= 3 else { return false }
        let v = vertices.map { LatLon(lat: round7($0.lat), lon: round7($0.lon)) }
        let ring = v + [v[0]]
        var sum = 0.0
        for i in 0..<(ring.count - 1) { sum += ring[i].lon * ring[i + 1].lat - ring[i + 1].lon * ring[i].lat }
        return sum == 0
    }

    /// The outline without its last points, as few as it takes to stop crossing itself, or nil when that would leave
    /// fewer than three points or does not help (then the person moves a corner).
    static func withoutCrossing(_ kind: GeometryKind, _ vertices: [LatLon]) -> [LatLon]? {
        guard crossesItself(kind, vertices) else { return nil }
        var kept = vertices
        while kept.count > 3 {
            kept.removeLast()
            if !crossesItself(kind, kept) { return kept }
        }
        return nil
    }

    private static func cross(_ o: LatLon, _ a: LatLon, _ b: LatLon) -> Double {
        (a.lon - o.lon) * (b.lat - o.lat) - (a.lat - o.lat) * (b.lon - o.lon)
    }

    private static func onSegment(_ a: LatLon, _ b: LatLon, _ p: LatLon) -> Bool {
        min(a.lon, b.lon) <= p.lon && p.lon <= max(a.lon, b.lon) && min(a.lat, b.lat) <= p.lat && p.lat <= max(a.lat, b.lat)
    }

    /// Whether the closed sides a-b and c-d share any point.
    private static func sidesTouch(_ a: LatLon, _ b: LatLon, _ c: LatLon, _ d: LatLon) -> Bool {
        let d1 = cross(a, b, c), d2 = cross(a, b, d), d3 = cross(c, d, a), d4 = cross(c, d, b)
        if ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0)) { return true }
        if d1 == 0 && onSegment(a, b, c) { return true }
        if d2 == 0 && onSegment(a, b, d) { return true }
        if d3 == 0 && onSegment(c, d, a) { return true }
        if d4 == 0 && onSegment(c, d, b) { return true }
        return false
    }

    /// Neighbouring sides meet at one corner; they only collide if one doubles back over the other.
    private static func adjacentOverlap(_ a: LatLon, _ shared: LatLon, _ b: LatLon) -> Bool {
        if cross(a, shared, b) != 0 { return false }
        return (a.lon - shared.lon) * (b.lon - shared.lon) + (a.lat - shared.lat) * (b.lat - shared.lat) > 0
    }

    private static func round7(_ v: Double) -> Double { (v * 1e7).rounded() / 1e7 }

    /// A longitude brought into -180...180 (a map panned round the world reports one outside it), as the web does.
    static func wrapLon(_ lon: Double) -> Double {
        guard lon.isFinite, lon < -180 || lon > 180 else { return lon }
        let r = (lon + 180).truncatingRemainder(dividingBy: 360)
        return (r < 0 ? r + 360 : r) - 180
    }
}
