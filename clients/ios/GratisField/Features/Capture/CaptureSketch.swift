// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What the map draws while a shape is being placed: the outline so far and a dot per vertex, as one GeoJSON
/// `FeatureCollection` for a single map source. Pure, so it is tested without MapLibre.
enum CaptureSketch {
    static let empty = #"{"type":"FeatureCollection","features":[]}"#

    static func geoJSON(_ kind: GeometryKind, _ vertices: [LatLon]) -> String {
        if vertices.isEmpty { return empty }
        func pos(_ p: LatLon) -> JSONValue { .array([.number(p.lon), .number(p.lat)]) }
        func feature(_ geometry: JSONValue, last: Bool = false) -> JSONValue {
            .object(["type": .string("Feature"), "properties": .object(["last": .bool(last)]), "geometry": geometry])
        }
        var features: [JSONValue] = []
        switch kind {
        case .point:
            break
        case .line:
            if vertices.count >= 2 {
                features.append(feature(.object(["type": .string("LineString"), "coordinates": .array(vertices.map(pos))])))
            }
        case .polygon:
            if vertices.count >= 3, let shape = Geometries.geoJSON(.polygon, vertices) {
                features.append(feature(shape))
            } else if vertices.count == 2 {
                features.append(feature(.object(["type": .string("LineString"), "coordinates": .array(vertices.map(pos))])))
            }
        }
        for (i, v) in vertices.enumerated() {
            features.append(feature(.object(["type": .string("Point"), "coordinates": pos(v)]), last: i == vertices.count - 1))
        }
        return JSONValue.object(["type": .string("FeatureCollection"), "features": .array(features)]).jsonString
    }
}
