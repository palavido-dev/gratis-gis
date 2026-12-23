// SPDX-License-Identifier: AGPL-3.0-or-later
import MapLibre
import UIKit

/// What a utility network trace draws over the collection's map: the pipes it found, the valves to close (both GeoJSON
/// feature collections) and the spot that was tapped.
struct TraceOverlay: Equatable {
    var highlight: String?
    var close: String?
    var tap: NetworkTap?

    static let empty = TraceOverlay()
}

/// The trace's three layers, on top of everything else the map draws: the pipes in orange, the valves to close as red
/// dots, the tapped spot as a ring.
enum TraceLayers {
    static let emptyCollection = "{\"type\":\"FeatureCollection\",\"features\":[]}"
    private static let highlightId = "trace-highlight"
    private static let closeId = "trace-close"
    private static let tapId = "trace-tap"

    private static func shape(_ text: String) -> MLNShape {
        (try? MLNShape(data: Data(text.utf8), encoding: String.Encoding.utf8.rawValue)) ?? MLNShapeCollection(shapes: [])
    }

    static func install(on style: MLNStyle, overlay: TraceOverlay) {
        let highlight = MLNShapeSource(identifier: highlightId, shape: shape(overlay.highlight ?? emptyCollection), options: nil)
        let close = MLNShapeSource(identifier: closeId, shape: shape(overlay.close ?? emptyCollection), options: nil)
        let tap = MLNShapeSource(identifier: tapId, shape: tapShape(overlay.tap), options: nil)
        style.addSource(highlight)
        style.addSource(close)
        style.addSource(tap)
        let line = MLNLineStyleLayer(identifier: "trace-highlight-line", source: highlight)
        line.lineColor = NSExpression(forConstantValue: UIColor(red: 0.941, green: 0.541, blue: 0, alpha: 1))
        line.lineWidth = NSExpression(forConstantValue: 5)
        line.lineCap = NSExpression(forConstantValue: NSValue(mlnLineCap: .round))
        line.lineJoin = NSExpression(forConstantValue: NSValue(mlnLineJoin: .round))
        style.addLayer(line)
        let dots = MLNCircleStyleLayer(identifier: "trace-close-dot", source: close)
        dots.circleRadius = NSExpression(forConstantValue: 9)
        dots.circleColor = NSExpression(forConstantValue: UIColor(red: 0.839, green: 0.157, blue: 0.157, alpha: 1))
        dots.circleStrokeColor = NSExpression(forConstantValue: UIColor.white)
        dots.circleStrokeWidth = NSExpression(forConstantValue: 2.5)
        style.addLayer(dots)
        let ring = MLNCircleStyleLayer(identifier: "trace-tap-ring", source: tap)
        ring.circleRadius = NSExpression(forConstantValue: 11)
        ring.circleColor = NSExpression(forConstantValue: UIColor.clear)
        ring.circleStrokeColor = NSExpression(forConstantValue: UIColor(red: 0.114, green: 0.306, blue: 0.847, alpha: 1))
        ring.circleStrokeWidth = NSExpression(forConstantValue: 3)
        style.addLayer(ring)
    }

    static func update(on style: MLNStyle, overlay: TraceOverlay) {
        (style.source(withIdentifier: highlightId) as? MLNShapeSource)?.shape = shape(overlay.highlight ?? emptyCollection)
        (style.source(withIdentifier: closeId) as? MLNShapeSource)?.shape = shape(overlay.close ?? emptyCollection)
        (style.source(withIdentifier: tapId) as? MLNShapeSource)?.shape = tapShape(overlay.tap)
    }

    private static func tapShape(_ tap: NetworkTap?) -> MLNShape {
        guard let tap else { return shape(emptyCollection) }
        let point = MLNPointFeature()
        point.coordinate = CLLocationCoordinate2D(latitude: tap.lat, longitude: tap.lon)
        return point
    }
}
