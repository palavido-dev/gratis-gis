// SPDX-License-Identifier: AGPL-3.0-or-later
import MapLibre
import UIKit

/// The map layers that draw `CaptureSketch`: a soft fill, the outline, a dot per vertex and a ring on the last.
/// Added on top of the collection's layers each time a style loads, and fed new GeoJSON as vertices change.
enum CaptureSketchLayers {
    static let sourceId = "capture-sketch"
    static let dotsLayerId = "capture-sketch-dots"
    private static let colour = UIColor(red: 0.07, green: 0.36, blue: 0.51, alpha: 1)

    static func install(on style: MLNStyle, json: String) {
        let source = MLNShapeSource(identifier: sourceId, features: [], options: nil)
        style.addSource(source)
        let fill = MLNFillStyleLayer(identifier: "capture-sketch-fill", source: source)
        fill.predicate = NSPredicate(format: "$geometryType = 'Polygon'")
        fill.fillColor = NSExpression(forConstantValue: colour)
        fill.fillOpacity = NSExpression(forConstantValue: 0.2)
        style.addLayer(fill)
        let line = MLNLineStyleLayer(identifier: "capture-sketch-line", source: source)
        // A route's straight line between stops is dotted (its own layer); everything else is solid.
        line.predicate = NSPredicate(format: "dashed != YES")
        line.lineColor = NSExpression(forConstantValue: colour)
        line.lineWidth = NSExpression(forConstantValue: 3)
        line.lineJoin = NSExpression(forConstantValue: NSValue(mlnLineJoin: .round))
        line.lineCap = NSExpression(forConstantValue: NSValue(mlnLineCap: .round))
        style.addLayer(line)
        let dashed = MLNLineStyleLayer(identifier: "capture-sketch-dashed", source: source)
        dashed.predicate = NSPredicate(format: "dashed == YES")
        dashed.lineColor = NSExpression(forConstantValue: colour)
        dashed.lineWidth = NSExpression(forConstantValue: 3)
        dashed.lineDashPattern = NSExpression(forConstantValue: [2, 1])
        style.addLayer(dashed)
        let dots = MLNCircleStyleLayer(identifier: dotsLayerId, source: source)
        dots.predicate = NSPredicate(format: "$geometryType = 'Point'")
        dots.circleColor = NSExpression(forConstantValue: UIColor.white)
        dots.circleRadius = NSExpression(forConstantValue: 6)
        dots.circleStrokeColor = NSExpression(forConstantValue: colour)
        dots.circleStrokeWidth = NSExpression(forConstantValue: 3)
        style.addLayer(dots)
        update(on: style, json: json)
    }

    static func update(on style: MLNStyle, json: String) {
        guard let source = style.source(withIdentifier: sourceId) as? MLNShapeSource else { return }
        if let shape = try? MLNShape(data: Data(json.utf8), encoding: String.Encoding.utf8.rawValue) {
            source.shape = shape
        }
    }
}
