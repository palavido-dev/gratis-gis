// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// How a web map layer is coloured, from the map item's `layers[].renderer` (`MapLayerRenderer` in
/// `packages/shared-types/src/map.ts`). Mirrors Android's `LayerRenderer`.
enum LayerRenderer: Equatable {
    /// One colour for every feature: the layer's style colour.
    case simple
    case uniqueValues(field: String, categories: [(value: String, color: String)])
    /// `colors` has `stops.count + 1` entries, the first for input below `stops[0]`.
    case classBreaks(field: String, stops: [Double], colors: [String])
    case timeBins(field: String, boundaries: [String], binColors: [String], defaultColor: String)

    static func == (a: LayerRenderer, b: LayerRenderer) -> Bool {
        switch (a, b) {
        case (.simple, .simple): return true
        case let (.uniqueValues(f1, c1), .uniqueValues(f2, c2)): return f1 == f2 && c1.map { [$0.value, $0.color] } == c2.map { [$0.value, $0.color] }
        case let (.classBreaks(f1, s1, c1), .classBreaks(f2, s2, c2)): return f1 == f2 && s1.map(Optional.some) == s2.map(Optional.some) && c1 == c2
        case let (.timeBins(f1, b1, c1, d1), .timeBins(f2, b2, c2, d2)): return f1 == f2 && b1 == b2 && c1 == c2 && d1 == d2
        default: return false
        }
    }
}

struct PointPaint: Equatable {
    var color: String
    var radius: Double
    var strokeColor: String
    var strokeWidth: Double
}

struct LinePaint: Equatable {
    var color: String
    var width: Double
    var dash: [Double]
    var cap: String
    var join: String
}

/// A layer's text labels, from the map item's `layers[].labels` (`MapLayerLabels` in shared-types) and the label zoom
/// range in `layers[].scale`. Present only when labels are on and the template is not empty. Mirrors Android's
/// `LayerLabels`.
struct LayerLabels: Equatable {
    /// Handlebars-lite text: `{{field}}` tokens with optional `| upper` / `| lower`, other text verbatim.
    var template: String
    var size: Double
    var color: String
    var haloColor: String
    var haloWidth: Double
    /// One of center, top, bottom, left, right.
    var anchor: String
    /// In em, positive Y is down on screen.
    var offsetX: Double
    var offsetY: Double
    /// Follow a line's shape instead of sitting at one point. Only meaningful on a line layer.
    var alongLine: Bool
    var minZoom: Double?
    var maxZoom: Double?
}

struct PolygonPaint: Equatable {
    var fillColor: String
    var fillOpacity: Double
    var strokeColor: String
    var strokeWidth: Double
    var strokeDash: [Double]
    var strokeCap: String
    var strokeJoin: String
}

/// What a layer looks like on the map: the web map's own style, renderer, opacity and zoom range, translated.
/// Nothing here decides anything about a feature (which class it falls in is the MapLibre expression's job,
/// evaluated by the renderer, the same expression the web builds).
///
/// Not drawn yet, so a layer using them looks plainer here than on the web: icon markers (a circle in the
/// layer's colour stands in), 3D extrusion, per-zoom symbology classes, and the layer's attribute filter.
struct LayerPaint: Equatable {
    /// 0 to 1, multiplied into every fill, stroke and circle alpha.
    var opacity: Double
    var minZoom: Double?
    var maxZoom: Double?
    /// Circle radii grow and shrink with zoom, as the web does by default.
    var scaleWithZoom: Bool
    var point: PointPaint
    var line: LinePaint
    var polygon: PolygonPaint
    var renderer: LayerRenderer
    /// Text labels, or nil when the layer has none turned on.
    var labels: LayerLabels? = nil
    /// The author's name for each time bin (blank when unnamed), by bin; empty when the renderer has none.
    var timeBinLabels: [String] = []

    /// The colour a legend swatch or a details header shows for a layer of `kind`.
    func swatchColor(_ kind: GeometryKind) -> String {
        switch kind {
        case .point: return point.color
        case .line: return line.color
        case .polygon: return polygon.fillColor
        }
    }

    /// The plain look of a layer the web map does not style: one colour, fixed sizes.
    static func plain(_ color: String) -> LayerPaint {
        LayerPaint(opacity: 1, minZoom: nil, maxZoom: nil, scaleWithZoom: false,
                   point: PointPaint(color: color, radius: LayerStyle.pointRadius, strokeColor: LayerStyle.strokeColor, strokeWidth: LayerStyle.pointStroke),
                   line: LinePaint(color: color, width: LayerStyle.lineWidth, dash: [], cap: "round", join: "round"),
                   polygon: PolygonPaint(fillColor: color, fillOpacity: LayerStyle.polygonFillOpacity, strokeColor: color,
                                         strokeWidth: LayerStyle.polygonOutlineWidth, strokeDash: [], strokeCap: "round", strokeJoin: "round"),
                   renderer: .simple)
    }
}

/// Reads a web map layer's look and builds the MapLibre expressions for it. The web draws with MapLibre GL JS,
/// the apps with MapLibre Native; the expression language is the same, so the colour expressions here are the
/// ones `rendererColor` and `timeBinsColorExpression` build in portal-web, handed to the renderer as JSON.
enum WebMapStyles {
    /// Zoom to size factor for circle radii, `ZOOM_SCALE_STOPS` in map-canvas.tsx.
    static let zoomScaleStops: [(zoom: Double, factor: Double)] = [(3, 0.3), (8, 0.6), (14, 1.0), (18, 1.3)]

    /// `dashArrayFor` in shared-types: the presets as MapLibre dash arrays.
    static func dashArray(_ style: String?) -> [Double] {
        switch style {
        case "dash": return [4, 2]
        case "short-dash": return [2, 2]
        case "long-dash": return [8, 2]
        case "dot": return [0.5, 2]
        case "dash-dot": return [4, 2, 0.5, 2]
        case "dash-dot-dot": return [4, 2, 0.5, 2, 0.5, 2]
        default: return []
        }
    }

    /// The look of one `layers[]` entry of a map item, or nil when it has no style block (the plain look
    /// applies). A missing or odd field takes the value the web editor starts a layer with.
    static func parse(_ layer: JSONValue) -> LayerPaint? {
        guard let style = layer["style"], style.objectValue != nil else { return nil }
        let point = style["point"], line = style["line"], polygon = style["polygon"], scale = layer["scale"]
        let fillColor = color(polygon, "fillColor", defaultColor)
        let pointPaint = parsePoint(point)
        let linePaint = parseLine(line)
        let polygonPaint = parsePolygon(polygon, fillColor: fillColor)
        let opacity: Double = min(1, max(0, num(layer, "opacity") ?? 1))
        let scaleWithZoom: Bool = scale?["scaleWithZoom"]?.boolValue ?? true
        return LayerPaint(
            opacity: opacity,
            minZoom: num(scale, "minZoom"),
            maxZoom: num(scale, "maxZoom"),
            scaleWithZoom: scaleWithZoom,
            point: pointPaint,
            line: linePaint,
            polygon: polygonPaint,
            renderer: parseRenderer(layer["renderer"]),
            timeBinLabels: parseTimeBinLabels(layer["renderer"]))
    }

    /// `bins[].label` of a time-bins renderer, one entry per bin that has a colour (blank when unnamed).
    private static func parseTimeBinLabels(_ r: JSONValue?) -> [String] {
        guard let r, str(r, "kind") == "time-bins" else { return [] }
        return (r["bins"]?.arrayValue ?? []).compactMap { o in
            str(o, "color") == nil ? nil : (str(o, "label") ?? "").trimmingCharacters(in: .whitespaces)
        }
    }

    private static let labelAnchors: Set<String> = ["center", "top", "bottom", "left", "right"]

    /// Smallest label and halo a field app draws, as `FIELD_LABEL_MIN_SIZE` in shared-types.
    static let fieldLabelMinSize = 15.0
    static let fieldLabelMinHalo = 2.0

    /// The text labels of one `layers[]` entry, or nil when labels are off or the template is blank. A missing or
    /// odd field takes the value the web editor starts a layer with (`DEFAULT_LAYER_LABELS`).
    static func parseLabels(_ layer: JSONValue) -> LayerLabels? {
        guard let labels = layer["labels"], labels.objectValue != nil, labels["enabled"]?.boolValue == true else { return nil }
        guard let template = str(labels, "template"), !template.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
        let scale = layer["scale"]
        let anchor = str(labels, "anchor").flatMap { labelAnchors.contains($0) ? $0 : nil } ?? "top"
        return LayerLabels(
            template: template,
            size: min(72, max(fieldLabelMinSize, num(labels, "size") ?? 16)),
            color: color(labels, "color", "#111827"),
            haloColor: color(labels, "haloColor", "#ffffff"),
            haloWidth: max(fieldLabelMinHalo, num(labels, "haloWidth") ?? 2.5),
            anchor: anchor,
            offsetX: num(labels, "offsetX") ?? 0,
            offsetY: num(labels, "offsetY") ?? 1.1,
            alongLine: str(labels, "placement") == "line",
            minZoom: num(scale, "labelsMinZoom"),
            maxZoom: num(scale, "labelsMaxZoom"))
    }

    /// `templateToExpression` in portal-web `map-canvas.tsx`: the label template as a MapLibre text expression.
    /// `"Site {{name}}"` becomes `["concat", "Site ", ["to-string", ["get", "name"]]]`. A template with no token is
    /// plain text (a JSON string). `upper` and `lower` are honoured; any other formatter shows the raw value, as the popup still formats it on tap.
    static func labelTextExpression(_ template: String) -> JSONValue {
        let pattern = #"\{\{\s*([\w.-]+)\s*(?:\|\s*([\w.-]+)(?:\s*:\s*([^}]+))?\s*)?\}\}"#
        guard let re = try? NSRegularExpression(pattern: pattern) else { return .string(template) }
        let text = template as NSString
        var parts: [JSONValue] = []
        var last = 0
        for m in re.matches(in: template, range: NSRange(location: 0, length: text.length)) {
            if m.range.location > last { parts.append(.string(text.substring(with: NSRange(location: last, length: m.range.location - last)))) }
            let field = text.substring(with: m.range(at: 1))
            let formatter = m.range(at: 2).location == NSNotFound ? "" : text.substring(with: m.range(at: 2)).lowercased()
            let base: JSONValue = .array([.string("to-string"), .array([.string("get"), .string(field)])])
            switch formatter {
            case "upper": parts.append(.array([.string("upcase"), base]))
            case "lower": parts.append(.array([.string("downcase"), base]))
            // The web's `number-format` needs an options object that the iOS expression bridge silently drops, which
            // blanks the label. So `number` is the value read as a number and written plainly, on both apps (no
            // thousands separator).
            case "number":
                parts.append(.array([.string("to-string"), .array([.string("to-number"), .array([.string("get"), .string(field)])])]))
            default: parts.append(base)
            }
            last = m.range.location + m.range.length
        }
        if last < text.length { parts.append(.string(text.substring(from: last))) }
        if parts.isEmpty { return .string("") }
        if parts.count == 1, case .string = parts[0] { return parts[0] }
        return .array([.string("concat")] + parts)
    }

    private static func parsePoint(_ v: JSONValue?) -> PointPaint {
        let c: String = color(v, "color", defaultColor)
        let r: Double = num(v, "radius") ?? 6
        let sc: String = color(v, "strokeColor", "#ffffff")
        let sw: Double = num(v, "strokeWidth") ?? 1.5
        return PointPaint(color: c, radius: r, strokeColor: sc, strokeWidth: sw)
    }

    private static func parseLine(_ v: JSONValue?) -> LinePaint {
        let c: String = color(v, "color", defaultColor)
        let w: Double = num(v, "width") ?? 3
        let dash: [Double] = dashArray(str(v, "dashStyle"))
        let cap: String = orDefault(str(v, "cap"), "round")
        let join: String = orDefault(str(v, "join"), "round")
        return LinePaint(color: c, width: w, dash: dash, cap: cap, join: join)
    }

    private static func parsePolygon(_ v: JSONValue?, fillColor: String) -> PolygonPaint {
        let opacity: Double = min(1, max(0, num(v, "fillOpacity") ?? 0.4))
        let sc: String = color(v, "strokeColor", fillColor)
        let sw: Double = num(v, "strokeWidth") ?? 2
        let dash: [Double] = dashArray(str(v, "strokeDashStyle"))
        let cap: String = orDefault(str(v, "strokeCap"), "round")
        let join: String = orDefault(str(v, "strokeJoin"), "round")
        return PolygonPaint(fillColor: fillColor, fillOpacity: opacity, strokeColor: sc, strokeWidth: sw,
                            strokeDash: dash, strokeCap: cap, strokeJoin: join)
    }

    private static func parseRenderer(_ r: JSONValue?) -> LayerRenderer {
        guard let r, r.objectValue != nil else { return .simple }
        let field = str(r, "field")
        switch str(r, "kind") {
        case "unique-values":
            let cats: [(value: String, color: String)] = (r["categories"]?.arrayValue ?? []).compactMap { o in
                guard let v = str(o, "value"), let c = str(o, "color") else { return nil }
                return (v, c)
            }
            guard let field, !field.isEmpty, !cats.isEmpty else { return .simple }
            return .uniqueValues(field: field, categories: cats)
        case "class-breaks":
            let stops = (r["stops"]?.arrayValue ?? []).map { $0.doubleValue ?? .nan }
            let colors = (r["colors"]?.arrayValue ?? []).compactMap { $0.stringValue }
            guard let field, !field.isEmpty else { return .simple }
            return .classBreaks(field: field, stops: stops, colors: colors)
        case "time-bins":
            let boundaries = (r["boundaries"]?.arrayValue ?? []).compactMap { $0.stringValue }
            let bins = (r["bins"]?.arrayValue ?? []).compactMap { str($0, "color") }
            guard let field, !field.isEmpty, let def = str(r, "defaultColor") else { return .simple }
            return .timeBins(field: field, boundaries: boundaries, binColors: bins, defaultColor: def)
        default:
            return .simple
        }
    }

    /// The colour a feature gets: `fallback` for the simple renderer, or the renderer's own expression with
    /// `fallback` for what it does not cover. `fallback` is a CSS colour string. The result is a MapLibre
    /// expression as JSON, or just the colour (a string) when nothing is data-driven.
    static func colorExpression(_ renderer: LayerRenderer, fallback: String) -> JSONValue {
        let fb = JSONValue.string(fallback)
        switch renderer {
        case .simple:
            return fb
        case .uniqueValues(let field, let categories):
            // MapLibre rejects a match with a repeated label: the first one wins.
            var seen = Set<String>()
            var out: [JSONValue] = [.string("match"), .array([.string("to-string"), .array([.string("get"), .string(field)])])]
            for (value, color) in categories where seen.insert(value).inserted {
                out.append(.string(value))
                out.append(.string(color))
            }
            out.append(fb)
            return .array(out)
        case .classBreaks(let field, let stops, let colors):
            guard let classes = normalizeClassBreaks(stops: stops, colors: colors) else { return fb }
            var out: [JSONValue] = [.string("step"), .array([.string("to-number"), .array([.string("get"), .string(field)])]), .string(classes.colors[0])]
            for i in classes.stops.indices {
                out.append(.number(classes.stops[i]))
                out.append(.string(classes.colors[i + 1]))
            }
            return .array(out)
        case .timeBins(let field, let boundaries, let binColors, let defaultColor):
            guard !boundaries.isEmpty, binColors.count == boundaries.count + 1 else { return fb }
            let prop = JSONValue.array([.string("get"), .string(field)])
            let notHas: JSONValue = .array([.string("!"), .array([.string("has"), .string(field)])])
            let notString: JSONValue = .array([.string("!="), .array([.string("typeof"), prop]), .string("string")])
            var out: [JSONValue] = [.string("case")]
            out.append(notHas)
            out.append(.string(defaultColor))
            out.append(notString)
            out.append(.string(defaultColor))
            for i in boundaries.indices {
                out.append(.array([.string("<"), prop, .string(boundaries[i])]))
                out.append(.string(binColors[i]))
            }
            out.append(.string(binColors[boundaries.count]))
            return .array(out)
        }
    }

    /// `normalizeClassBreaks` in portal-web `lib/renderer-classes.ts`: stops sorted and made strictly ascending
    /// (MapLibre's `step` rejects anything else), each carrying the colour that follows it. Nil when the
    /// renderer is not fully set up.
    static func normalizeClassBreaks(stops: [Double], colors: [String]) -> (stops: [Double], colors: [String])? {
        guard !stops.isEmpty, colors.count == stops.count + 1 else { return nil }
        struct Pair { let stop: Double; let color: String; let index: Int }
        var pairs: [Pair] = []
        for (i, stop) in stops.enumerated() where stop.isFinite {
            pairs.append(Pair(stop: stop, color: colors[i + 1], index: i))
        }
        pairs.sort { (a: Pair, b: Pair) -> Bool in
            if a.stop != b.stop { return a.stop < b.stop }
            return a.index < b.index
        }
        var outStops: [Double] = []
        var outColors = [colors[0]]
        for p in pairs {
            if let last = outStops.last, last == p.stop { continue }
            outStops.append(p.stop)
            outColors.append(p.color)
        }
        return outStops.isEmpty ? nil : (outStops, outColors)
    }

    /// A circle radius as a zoom-scaled expression, or the plain number, as `zoomScaleNumber` does.
    static func radiusExpression(base: Double, scaleWithZoom: Bool) -> JSONValue {
        guard scaleWithZoom else { return .number(base) }
        var out: [JSONValue] = [.string("interpolate"), .array([.string("linear")]), .array([.string("zoom")])]
        for (z, k) in zoomScaleStops {
            out.append(.number(z))
            out.append(.number(base * k))
        }
        return .array(out)
    }

    private static let defaultColor = "#2563eb"

    private static func str(_ v: JSONValue?, _ key: String) -> String? { v?[key]?.stringValue }
    private static func num(_ v: JSONValue?, _ key: String) -> Double? { v?[key]?.doubleValue }
    private static func color(_ v: JSONValue?, _ key: String, _ fallback: String) -> String {
        guard let s = str(v, key), !s.trimmingCharacters(in: .whitespaces).isEmpty else { return fallback }
        return s
    }
    private static func orDefault(_ s: String?, _ fallback: String) -> String {
        guard let s, !s.trimmingCharacters(in: .whitespaces).isEmpty else { return fallback }
        return s
    }
}
