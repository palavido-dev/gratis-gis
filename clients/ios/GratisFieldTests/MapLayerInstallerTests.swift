// SPDX-License-Identifier: AGPL-3.0-or-later
import MapLibre
import UIKit
import XCTest
@testable import GratisField

/// Builds the real MapLibre layers for every renderer and geometry. The 0.0.4 crash was in this step (a
/// `to-color` call on a constant string aborts inside Foundation), and the JSON-only style tests never reached it.
@MainActor
final class MapLayerInstallerTests: XCTestCase {
    private func renderers() -> [(String, LayerRenderer)] {
        [("simple", .simple),
         ("uniqueValues", .uniqueValues(field: "type", categories: [("a", "#ff0000"), ("b", "rgb(0, 128, 0)")])),
         ("classBreaks", .classBreaks(field: "n", stops: [1, 10], colors: ["#111", "#222222", "#33333380"])),
         ("timeBins", .timeBins(field: "d", boundaries: ["2020-01-01"], binColors: ["#aaa", "#bbb"], defaultColor: "#cccccc"))]
    }

    private func spec(_ kind: GeometryKind, _ renderer: LayerRenderer, color: String = "#3b7a57") -> MapLayerSpec {
        var s = MapLayerSpec(dataLayerId: "d", layerKey: "k", title: "T", kind: kind, visible: true, color: color, look: nil)
        s.paint.renderer = renderer
        return s
    }

    func testEveryRendererAndGeometryBuildsItsLayers() {
        let source = MLNShapeSource(identifier: "s", features: [], options: nil)
        for (name, renderer) in renderers() {
            for kind in [GeometryKind.point, .line, .polygon] {
                let layers = MapLayerInstaller.makeLayers(for: spec(kind, renderer), source: source)
                XCTAssertEqual(layers.count, kind == .polygon ? 2 : 1, "\(name) \(kind)")
            }
        }
    }

    private func labelled(_ kind: GeometryKind, template: String, alongLine: Bool = false) -> MapLayerSpec {
        var s = spec(kind, .simple)
        s.paint.labels = LayerLabels(template: template, size: 12, color: "#111827", haloColor: "#ffffff", haloWidth: 1.5,
                                     anchor: "top", offsetX: 0, offsetY: 1.1, alongLine: alongLine, minZoom: nil, maxZoom: nil)
        return s
    }

    /// A label template reaches MapLibre without the bridge refusing it (a bad expression aborts inside
    /// Foundation, as the 0.0.4 colour crash did), and the text comes back from the layer, so it is really set.
    private func assertLabelBuilds(_ template: String, file: StaticString = #filePath, line: UInt = #line) {
        let geo = MLNShapeSource(identifier: "g", features: [], options: nil)
        let layers = MapLayerInstaller.makeLayers(for: labelled(.point, template: template), source: geo)
        XCTAssertEqual(layers.count, 2, template, file: file, line: line)
        XCTAssertNotNil((layers.last as? MLNSymbolStyleLayer)?.text, template, file: file, line: line)
    }

    func testLabelPlainText() { assertLabelBuilds("Plain") }
    func testLabelOneField() { assertLabelBuilds("{{name}}") }
    func testLabelUpperAndLower() { assertLabelBuilds("Site {{site_id | upper}}: {{name | lower}}") }
    func testLabelNumberInText() { assertLabelBuilds("{{pop | number}} people") }
    func testLabelNumberAlone() { assertLabelBuilds("{{pop | number}}") }

    /// A tiled line or polygon is labelled once: the geometry without the mark, plus the portal's label points.
    func testTiledShapesAreLabelledFromTheirLabelPoints() {
        let tiles = MLNVectorTileSource(identifier: "t", tileURLTemplates: ["https://x/{z}/{x}/{y}.mvt"], options: nil)
        let geo = MLNShapeSource(identifier: "g", features: [], options: nil)
        let poly = labelled(.polygon, template: "{{name}}")
        let tiled = MapLayerInstaller.makeLayers(for: poly, source: tiles)
        XCTAssertEqual(tiled.map(\.identifier), [poly.fillId, poly.outlineId, poly.labelId, poly.labelPointId])
        XCTAssertNotNil((tiled[2] as? MLNSymbolStyleLayer)?.predicate)
        XCTAssertEqual(MapLayerInstaller.makeLayers(for: poly, source: geo).map(\.identifier), [poly.fillId, poly.outlineId, poly.labelId])
        let along = labelled(.line, template: "{{name}}", alongLine: true)
        XCTAssertEqual(MapLayerInstaller.makeLayers(for: along, source: tiles).map(\.identifier), [along.lineId, along.labelId])
    }

    func testOddColoursNeverCrashAndFallBack() {
        let source = MLNShapeSource(identifier: "s", features: [], options: nil)
        for color in ["", "not a colour", "#12", "#gggggg", "rgb(1,2)", "var(--x)", "hsl(10 20% 30%)", "hsl(x)", "  #FFF  ", "#ff00ff00ff", "rgb(999,-5,abc)"] {
            // The odd string goes everywhere a colour can: the layer's own colours and every renderer's.
            let odd: [(String, LayerRenderer)] = [
                ("simple", .simple),
                ("uniqueValues", .uniqueValues(field: "t", categories: [("a", color), ("b", "#00ff00")])),
                ("classBreaks", .classBreaks(field: "n", stops: [1, 2], colors: [color, "#222", color])),
                ("timeBins", .timeBins(field: "d", boundaries: ["2020"], binColors: [color, color], defaultColor: color))]
            for (name, renderer) in odd {
                for kind in [GeometryKind.point, .line, .polygon] {
                    var s = spec(kind, renderer, color: color)
                    s.paint.point.strokeColor = color
                    s.paint.polygon.strokeColor = color
                    XCTAssertFalse(MapLayerInstaller.makeLayers(for: s, source: source).isEmpty, "'\(color)' \(name) \(kind)")
                }
            }
        }
    }

    func testEveryColourInADataDrivenExpressionIsRewrittenAsRgba() throws {
        func outputs(_ e: JSONValue) -> [String] {
            guard case .array(let a) = e else { return [] }
            var out: [String] = []
            for i in a.indices { if case .string(let s) = a[i], s.hasPrefix("rgba(") { out.append(s) } }
            return out
        }
        let m = WebMapStyles.colorExpression(.uniqueValues(field: "t", categories: [("a", "red"), ("rgba", "#0f08")]), fallback: "nonsense")
        // A category value that looks like a colour stays a label.
        XCTAssertEqual(outputs(MapLayerInstaller.normalisingColours(m)),
                       ["rgba(255, 0, 0, 1.0)", "rgba(0, 255, 0, 0.533)", "rgba(37, 99, 235, 1.0)"])
        let step = MapLayerInstaller.normalisingColours(WebMapStyles.colorExpression(.classBreaks(field: "n", stops: [1], colors: ["#fff", "bad"]), fallback: "#000"))
        XCTAssertEqual(outputs(step), ["rgba(255, 255, 255, 1.0)", "rgba(37, 99, 235, 1.0)"])
        let cases = MapLayerInstaller.normalisingColours(WebMapStyles.colorExpression(
            .timeBins(field: "d", boundaries: ["2020"], binColors: ["#111", "#222"], defaultColor: "#333"), fallback: "#000"))
        XCTAssertEqual(outputs(cases).count, 4, "the two defaults, the first bin and the last bin")
    }

    func testNamedColoursAndHslMatchTheWeb() throws {
        func rgb(_ s: String) throws -> [Int] {
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            try XCTUnwrap(CssColor.parse(s), s).getRed(&r, green: &g, blue: &b, alpha: &a)
            return [r, g, b].map { Int(($0 * 255).rounded()) }
        }
        XCTAssertEqual(CssColor.names.count, 148)
        XCTAssertEqual(try rgb("darkgreen"), [0, 100, 0])
        XCTAssertEqual(try rgb("RebeccaPurple"), [102, 51, 153])
        XCTAssertEqual(try rgb("hsl(120 50% 30%)"), [38, 115, 38])
        XCTAssertEqual(try rgb("hsla(0, 100%, 50%, 0.5)"), [255, 0, 0])
        XCTAssertEqual(try rgb("hsl(240deg, 100%, 50%)"), [0, 0, 255])
    }

    func testTheColourParserReadsWhatThePortalSends() throws {
        func rgba(_ s: String) throws -> [Int] {
            var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
            try XCTUnwrap(CssColor.parse(s), s).getRed(&r, green: &g, blue: &b, alpha: &a)
            return [r, g, b, a].map { Int(($0 * 255).rounded()) }
        }
        XCTAssertEqual(try rgba("#f00"), [255, 0, 0, 255])
        XCTAssertEqual(try rgba("#f008"), [255, 0, 0, 136])
        XCTAssertEqual(try rgba("#3b7a57"), [59, 122, 87, 255])
        XCTAssertEqual(try rgba("#3B7A5780"), [59, 122, 87, 128])
        XCTAssertEqual(try rgba("rgb(10, 20, 30)"), [10, 20, 30, 255])
        XCTAssertEqual(try rgba("rgba(10,20,30,0.5)"), [10, 20, 30, 128])
        XCTAssertEqual(try rgba("rgb(100% 0% 0% / 50%)"), [255, 0, 0, 128])
        XCTAssertEqual(try rgba("White"), [255, 255, 255, 255])
        XCTAssertNil(CssColor.parse("#12"))
        XCTAssertNil(CssColor.parse("#xyz"))
        XCTAssertNil(CssColor.parse("rgb(a,b,c)"))
        XCTAssertNil(CssColor.parse("whatever"))
        XCTAssertEqual(CssColor.colour("whatever"), CssColor.fallback)
    }

    /// Adds the layers to a real style. Needs the simulator's graphics to load a style, so it is skipped
    /// where the runner has none; the tests above cover the step that crashed.
    func testTheLayersGoOntoALoadedStyle() async throws {
        final class Probe: NSObject, MLNMapViewDelegate {
            var loaded: XCTestExpectation?
            func mapView(_ mapView: MLNMapView, didFinishLoading style: MLNStyle) { loaded?.fulfill() }
        }
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 300, height: 300))
        let map = MLNMapView(frame: window.bounds)
        let probe = Probe()
        probe.loaded = expectation(description: "style")
        map.delegate = probe
        window.addSubview(map)
        window.makeKeyAndVisible()
        map.styleJSON = #"{"version":8,"sources":{},"layers":[]}"#
        let waited = await XCTWaiter.fulfillment(of: [probe.loaded!], timeout: 20)
        try XCTSkipIf(waited != .completed, "no style loaded on this runner (no graphics)")
        let style = try XCTUnwrap(map.style)
        var specs: [MapLayerSpec] = []
        for (i, (_, renderer)) in renderers().enumerated() {
            for kind in [GeometryKind.point, .line, .polygon] {
                var s = spec(kind, renderer)
                s.layerKey = "k\(i)\(kind)"
                specs.append(s)
            }
        }
        let content = MapContent(collectionId: "c1", title: "t", layers: specs, geoJson: [:], packages: [], onlineBasemap: nil, onlineBasemapId: nil, mapId: nil, basemapOptions: [], bounds: nil)
        MapLayerInstaller.install(content, on: style)
        for s in specs { XCTAssertNotNil(style.source(withIdentifier: s.sourceId), s.id) }
    }
}
