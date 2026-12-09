// SPDX-License-Identifier: AGPL-3.0-or-later
import MapLibre
import UIKit

extension JSONValue {
    /// The Foundation form MapLibre's expression parser takes.
    var foundationObject: Any {
        switch self {
        case .null: return NSNull()
        case .bool(let b): return b
        case .number(let n): return n
        case .string(let s): return s
        case .array(let a): return a.map(\.foundationObject)
        case .object(let o): return o.mapValues(\.foundationObject)
        }
    }
}

/// Adds a collection's layers to a loaded MapLibre style, drawn the way the web map says (renderer colours,
/// opacity, dashes, zoom range). The Apple-only half of the style code; the rules it follows (which
/// expression, which defaults) are in `WebMapStyles`, which is tested without MapLibre.
enum MapLayerInstaller {
    /// Layers bottom of the stack first (index 0 is the top of the web map's stack).
    static func install(_ content: MapContent, on style: MLNStyle) {
        for spec in content.layers.reversed() {
            if let tiles = content.vectorTiles[spec.id] {
                // Not downloaded: the layer's features are the portal's vector tiles, in the tile's `features` layer.
                let source = MLNVectorTileSource(identifier: spec.sourceId, tileURLTemplates: [tiles], options: [
                    .minimumZoomLevel: 0, .maximumZoomLevel: 22,
                ])
                style.addSource(source)
                for layer in makeLayers(for: spec, source: source) {
                    // The label points are their own layer inside the tiles; everything else is in `features`.
                    let inLabels = layer.identifier == spec.labelPointId
                    (layer as? MLNVectorStyleLayer)?.sourceLayerIdentifier = inLabels ? labelsSourceLayer : vectorSourceLayer
                    style.addLayer(layer)
                }
                // What this phone queued and the portal has not served yet, over the tiles.
                let pending = pendingSpec(spec)
                let overlay = shapeSource(id: pending.sourceId, text: content.geoJson[spec.id])
                style.addSource(overlay)
                for layer in makeLayers(for: pending, source: overlay) { style.addLayer(layer) }
                continue
            }
            let source = shapeSource(id: spec.sourceId, text: content.geoJson[spec.id])
            style.addSource(source)
            for layer in makeLayers(for: spec, source: source) { style.addLayer(layer) }
        }
    }

    /// The layer inside each tile that carries the features (portal-api's MVT writer).
    static let vectorSourceLayer = "features"
    /// The tiles' layer of label points, one per line and polygon (tile setting `labelPoints`), and the mark on
    /// the shapes it stands for.
    static let labelsSourceLayer = "labels"
    static let labelPointProp = "_label_point"

    /// The same look under other ids, for the queued features drawn over a layer's tiles.
    static func pendingSpec(_ spec: MapLayerSpec) -> MapLayerSpec {
        MapLayerSpec(dataLayerId: "queued:" + spec.dataLayerId, layerKey: spec.layerKey, title: spec.title, kind: spec.kind,
                     visible: spec.visible, color: spec.color, look: spec.look)
    }

    private static func shapeSource(id: String, text: String?) -> MLNShapeSource {
        let json = text ?? #"{"type":"FeatureCollection","features":[]}"#
        if let shape = try? MLNShape(data: Data(json.utf8), encoding: String.Encoding.utf8.rawValue) {
            return MLNShapeSource(identifier: id, shape: shape, options: nil)
        }
        return MLNShapeSource(identifier: id, features: [], options: nil)
    }

    /// The MapLibre layers for one spec, bottom first, not yet on a style (so a test can build them anywhere).
    static func makeLayers(for spec: MapLayerSpec, source: MLNSource) -> [MLNStyleLayer] {
        var layers: [MLNStyleLayer] = []
        let paint = spec.paint
        let opacity = NSExpression(forConstantValue: paint.opacity)
        func zoomRange(_ layer: MLNStyleLayer) {
            if let z = paint.minZoom { layer.minimumZoomLevel = Float(z) }
            if let z = paint.maxZoom { layer.maximumZoomLevel = Float(z) }
        }
        switch spec.kind {
        case .polygon:
            let fill = MLNFillStyleLayer(identifier: spec.fillId, source: source)
            fill.fillColor = colour(paint.renderer, paint.polygon.fillColor)
            fill.fillOpacity = NSExpression(forConstantValue: paint.polygon.fillOpacity * paint.opacity)
            zoomRange(fill)
            layers.append(fill)
            let outline = MLNLineStyleLayer(identifier: spec.outlineId, source: source)
            outline.lineColor = colour(paint.renderer, paint.polygon.strokeColor)
            outline.lineWidth = NSExpression(forConstantValue: paint.polygon.strokeWidth)
            outline.lineOpacity = opacity
            outline.lineCap = NSExpression(forConstantValue: NSValue(mlnLineCap: cap(paint.polygon.strokeCap)))
            outline.lineJoin = NSExpression(forConstantValue: NSValue(mlnLineJoin: join(paint.polygon.strokeJoin)))
            if !paint.polygon.strokeDash.isEmpty { outline.lineDashPattern = NSExpression(forConstantValue: paint.polygon.strokeDash.map { NSNumber(value: $0) }) }
            zoomRange(outline)
            layers.append(outline)
        case .line:
            let line = MLNLineStyleLayer(identifier: spec.lineId, source: source)
            line.lineColor = colour(paint.renderer, paint.line.color)
            line.lineWidth = NSExpression(forConstantValue: paint.line.width)
            line.lineOpacity = opacity
            line.lineCap = NSExpression(forConstantValue: NSValue(mlnLineCap: cap(paint.line.cap)))
            line.lineJoin = NSExpression(forConstantValue: NSValue(mlnLineJoin: join(paint.line.join)))
            if !paint.line.dash.isEmpty { line.lineDashPattern = NSExpression(forConstantValue: paint.line.dash.map { NSNumber(value: $0) }) }
            zoomRange(line)
            layers.append(line)
        case .point:
            let circle = MLNCircleStyleLayer(identifier: spec.circleId, source: source)
            circle.circleColor = colour(paint.renderer, paint.point.color)
            circle.circleRadius = expression(WebMapStyles.radiusExpression(base: paint.point.radius, scaleWithZoom: paint.scaleWithZoom))
            circle.circleStrokeColor = constantColour(paint.point.strokeColor)
            circle.circleStrokeWidth = NSExpression(forConstantValue: paint.point.strokeWidth)
            circle.circleOpacity = opacity
            circle.circleStrokeOpacity = opacity
            zoomRange(circle)
            layers.append(circle)
        }
        if let labels = paint.labels {
            let own = labelLayer(for: spec, labels, source: source)
            layers.append(own)
            // The portal marks each line and polygon once in the tiles' `labels` layer and tags the geometry itself
            // `_label_point`: label the geometry only where it is not marked, and the marked ones from their point,
            // so a shape cut by tile edges gets one label, as on the web. Not for text along a line, nor for
            // GeoJSON (downloaded or queued) features, which are not cut.
            let alongLine = labels.alongLine && spec.kind == .line
            if source is MLNVectorTileSource && !alongLine {
                own.predicate = NSPredicate(mglJSONObject: ["!=", ["get", labelPointProp], true])
                layers.append(labelLayer(for: spec, labels, source: source, id: spec.labelPointId))
            }
        }
        return layers
    }

    /// The font the portal serves for labels (`public/basemap/fonts`).
    static let labelFont = "Noto Sans Regular"

    /// The text labels of one layer, a symbol layer over its geometry.
    static func labelLayer(for spec: MapLayerSpec, _ labels: LayerLabels, source: MLNSource, id: String? = nil) -> MLNSymbolStyleLayer {
        let paint = spec.paint
        let symbol = MLNSymbolStyleLayer(identifier: id ?? spec.labelId, source: source)
        let text = WebMapStyles.labelTextExpression(labels.template)
        if case .string(let plain) = text {
            symbol.text = NSExpression(forConstantValue: plain)
        } else {
            symbol.text = NSExpression(mglJSONObject: text.foundationObject)
        }
        symbol.textFontNames = NSExpression(forConstantValue: [labelFont])
        symbol.textFontSize = NSExpression(forConstantValue: labels.size)
        symbol.textAnchor = NSExpression(forConstantValue: NSValue(mlnTextAnchor: textAnchor(labels.anchor)))
        symbol.textOffset = NSExpression(forConstantValue: NSValue(cgVector: CGVector(dx: labels.offsetX, dy: labels.offsetY)))
        symbol.textAllowsOverlap = NSExpression(forConstantValue: false)
        symbol.textPadding = NSExpression(forConstantValue: 2)
        symbol.textColor = constantColour(labels.color)
        symbol.textHaloColor = constantColour(labels.haloColor)
        symbol.textHaloWidth = NSExpression(forConstantValue: labels.haloWidth)
        symbol.textOpacity = NSExpression(forConstantValue: paint.opacity)
        if labels.alongLine && spec.kind == .line {
            symbol.symbolPlacement = NSExpression(forConstantValue: NSValue(mlnSymbolPlacement: .line))
        }
        // The label's own zoom range wins over the layer's; a layer's range still bounds both.
        if let z = labels.minZoom ?? paint.minZoom { symbol.minimumZoomLevel = Float(z) }
        if let z = labels.maxZoom ?? paint.maxZoom { symbol.maximumZoomLevel = Float(z) }
        return symbol
    }

    private static func textAnchor(_ s: String) -> MLNTextAnchor {
        switch s {
        case "center": return .center
        case "bottom": return .bottom
        case "left": return .left
        case "right": return .right
        default: return .top
        }
    }

    /// A plain colour as MapLibre iOS wants it: a `UIColor` constant. A `to-color` call on a constant string
    /// makes Foundation's predicate parser throw, and that aborts the app.
    static func constantColour(_ css: String) -> NSExpression {
        NSExpression(forConstantValue: CssColor.colour(css))
    }

    /// A colour (or colour expression) for a paint property: a constant when nothing is data-driven.
    static func colour(_ renderer: LayerRenderer, _ fallback: String) -> NSExpression {
        let e = WebMapStyles.colorExpression(renderer, fallback: fallback)
        if case .string(let s) = e { return constantColour(s) }
        return NSExpression(mglJSONObject: normalisingColours(e).foundationObject)
    }

    /// Every colour literal in a data-driven colour expression (`match`, `step`, `case` outputs and their
    /// fallback) rewritten as `rgba(r, g, b, a)`, or the fallback blue when unreadable. MapLibre core parses
    /// those literals as colours and the iOS setter raises on one it cannot read, which ends the app.
    static func normalisingColours(_ e: JSONValue) -> JSONValue {
        guard case .array(var items) = e, case .string(let op)? = items.first else { return e }
        let outputs: [Int]
        switch op {
        case "match": outputs = Array(stride(from: 3, to: items.count - 1, by: 2)) + [items.count - 1]
        case "step": outputs = [2] + Array(stride(from: 4, to: items.count, by: 2))
        case "case": outputs = Array(stride(from: 2, to: items.count - 1, by: 2)) + [items.count - 1]
        default: return e
        }
        for i in outputs where items.indices.contains(i) {
            if case .string(let s) = items[i] { items[i] = .string(CssColor.canonical(s)) }
        }
        return .array(items)
    }

    private static func expression(_ e: JSONValue) -> NSExpression {
        if case .number(let n) = e { return NSExpression(forConstantValue: n) }
        return NSExpression(mglJSONObject: e.foundationObject)
    }

    private static func cap(_ s: String) -> MLNLineCap {
        switch s {
        case "butt": return .butt
        case "square": return .square
        default: return .round
        }
    }

    private static func join(_ s: String) -> MLNLineJoin {
        switch s {
        case "bevel": return .bevel
        case "miter": return .miter
        default: return .round
        }
    }
}
