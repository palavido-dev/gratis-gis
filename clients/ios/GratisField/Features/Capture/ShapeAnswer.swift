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
        let rounded = vertices.prefix(maxVertices).map { LatLon(lat: round7($0.lat), lon: round7($0.lon)) }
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

    private static func round7(_ v: Double) -> Double { (v * 1e7).rounded() / 1e7 }
}
