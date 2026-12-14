// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class WebMapStylesTests: XCTestCase {
    private func json(_ text: String) -> JSONValue { JSONValue.parse(text)! }

    func testNoStyleBlockMeansThePlainLook() {
        XCTAssertNil(WebMapStyles.parse(json(##"{"opacity":0.5}"##)))
        let spec = MapLayerSpec(dataLayerId: "d", layerKey: "k", title: "T", kind: .point, visible: true, color: "#3b7a57", look: nil)
        XCTAssertEqual(spec.paint, .plain("#3b7a57"))
        XCTAssertEqual(spec.paint.swatchColor(.point), "#3b7a57")
        XCTAssertEqual(spec.paint.point.radius, 7.5)
        XCTAssertEqual(spec.paint.polygon.fillOpacity, 0.25)
    }

    func testAStyleBlockIsTranslatedWithTheEditorsDefaults() throws {
        let paint = try XCTUnwrap(WebMapStyles.parse(json(#"""
            {"opacity":1.7,"scale":{"minZoom":10,"maxZoom":18,"scaleWithZoom":false},
             "style":{"point":{"color":"#ff0000","radius":9},
                      "line":{"color":"#00ff00","width":5,"dashStyle":"dash","cap":" "},
                      "polygon":{"fillColor":"#0000ff","fillOpacity":2,"strokeDashStyle":"dot"}}}
            """#)))
        XCTAssertEqual(paint.opacity, 1, "clamped to 0...1")
        XCTAssertEqual(paint.minZoom, 10)
        XCTAssertEqual(paint.maxZoom, 18)
        XCTAssertFalse(paint.scaleWithZoom)
        XCTAssertEqual(paint.point.color, "#ff0000")
        XCTAssertEqual(paint.point.radius, 9)
        XCTAssertEqual(paint.point.strokeColor, "#ffffff")
        XCTAssertEqual(paint.point.strokeWidth, 1.5)
        XCTAssertEqual(paint.line.dash, [4, 2])
        XCTAssertEqual(paint.line.cap, "round", "a blank value takes the default")
        XCTAssertEqual(paint.polygon.fillOpacity, 1)
        XCTAssertEqual(paint.polygon.strokeColor, "#0000ff", "the stroke follows the fill when it says nothing")
        XCTAssertEqual(paint.polygon.strokeDash, [0.5, 2])
        XCTAssertEqual(paint.renderer, .simple)
        XCTAssertEqual(paint.swatchColor(.line), "#00ff00")
        let bare = try XCTUnwrap(WebMapStyles.parse(json(##"{"style":{}}"##)))
        XCTAssertEqual(bare.point.color, "#2563eb")
        XCTAssertTrue(bare.scaleWithZoom, "scaling with zoom is the web default")
        XCTAssertEqual(bare.polygon.fillOpacity, 0.4)
    }

    func testRenderersParseAndFallBackToSimpleWhenIncomplete() throws {
        func renderer(_ r: String) throws -> LayerRenderer {
            try XCTUnwrap(WebMapStyles.parse(json(##"{"style":{},"renderer":\##(r)}"##))).renderer
        }
        XCTAssertEqual(try renderer(##"{"kind":"unique-values","field":"type","categories":[{"value":"a","color":"#111"},{"value":"b"}]}"##),
                       .uniqueValues(field: "type", categories: [("a", "#111")]))
        XCTAssertEqual(try renderer(##"{"kind":"unique-values","field":"","categories":[{"value":"a","color":"#111"}]}"##), .simple)
        XCTAssertEqual(try renderer(##"{"kind":"class-breaks","field":"n","stops":[1,2],"colors":["#a","#b","#c"]}"##),
                       .classBreaks(field: "n", stops: [1, 2], colors: ["#a", "#b", "#c"]))
        XCTAssertEqual(try renderer(##"{"kind":"time-bins","field":"d","boundaries":["2020"],"bins":[{"color":"#a"},{"color":"#b"}],"defaultColor":"#z"}"##),
                       .timeBins(field: "d", boundaries: ["2020"], binColors: ["#a", "#b"], defaultColor: "#z"))
        XCTAssertEqual(try renderer(##"{"kind":"time-bins","field":"d"}"##), .simple, "no default colour")
        XCTAssertEqual(try renderer(##"{"kind":"heatmap"}"##), .simple)
    }

    func testColourExpressionsMatchTheWebsExpressions() throws {
        XCTAssertEqual(WebMapStyles.colorExpression(.simple, fallback: "#abc"), .string("#abc"))

        let unique = WebMapStyles.colorExpression(.uniqueValues(field: "t", categories: [("a", "#1"), ("a", "#2"), ("b", "#3")]), fallback: "#fb")
        XCTAssertEqual(unique.jsonString, ##"["match",["to-string",["get","t"]],"a","#1","b","#3","#fb"]"##, "the first of a repeated label wins")

        let breaks = WebMapStyles.colorExpression(.classBreaks(field: "n", stops: [10, 5, 5, .nan], colors: ["#c0", "#c1", "#c2", "#c3", "#c4"]), fallback: "#fb")
        XCTAssertEqual(breaks.jsonString, ##"["step",["to-number",["get","n"]],"#c0",5,"#c2",10,"#c1"]"##, "sorted, strictly ascending, each stop keeps the colour that follows it")
        XCTAssertEqual(WebMapStyles.colorExpression(.classBreaks(field: "n", stops: [1], colors: ["#a"]), fallback: "#fb"), .string("#fb"), "not fully set up")

        let bins = WebMapStyles.colorExpression(.timeBins(field: "d", boundaries: ["2020", "2022"], binColors: ["#a", "#b", "#c"], defaultColor: "#def"), fallback: "#fb")
        XCTAssertEqual(bins.jsonString, ##"["case",["!",["has","d"]],"#def",["!=",["typeof",["get","d"]],"string"],"#def",["<",["get","d"],"2020"],"#a",["<",["get","d"],"2022"],"#b","#c"]"##)
        XCTAssertEqual(WebMapStyles.colorExpression(.timeBins(field: "d", boundaries: ["2020"], binColors: ["#a"], defaultColor: "#def"), fallback: "#fb"), .string("#fb"), "bin colours must be one more than boundaries")
    }

    func testRadiusScalesWithZoomOnlyWhenAsked() {
        XCTAssertEqual(WebMapStyles.radiusExpression(base: 7.5, scaleWithZoom: false), .number(7.5))
        let e = WebMapStyles.radiusExpression(base: 10, scaleWithZoom: true)
        XCTAssertEqual(e.jsonString, ##"["interpolate",["linear"],["zoom"],3,3,8,6,14,10,18,13]"##)
    }

    func testAMapLayersLookReachesTheDrawnSpec() {
        let refs = [MapLayerRef(dataLayerId: "d", layerKey: "k", title: nil, visible: true,
                                look: json(##"{"style":{"point":{"color":"#ff0000"}},"opacity":0.5}"##))]
        let local = [LocalLayer(dataLayerId: "d", layerKey: "k", label: "L", geometryType: "Point")]
        let spec = MapDescriptors.orderLayers(refs: refs, local: local)[0]
        XCTAssertEqual(spec.paint.point.color, "#ff0000")
        XCTAssertEqual(spec.paint.opacity, 0.5)
    }

    func testLabelSettingsAreReadFromTheWebLayer() throws {
        let l = try XCTUnwrap(WebMapStyles.parseLabels(json(#"""
            {"scale":{"labelsMinZoom":12},
             "labels":{"enabled":true,"template":"Site {{site_id | upper}}: {{name}}","size":16,"color":"#222222",
                       "haloColor":"#eeeeee","haloWidth":2,"placement":"auto","anchor":"bottom","offsetX":0.5,"offsetY":-1}}
            """#)))
        XCTAssertEqual(l.template, "Site {{site_id | upper}}: {{name}}")
        XCTAssertEqual(l.size, 16)
        XCTAssertEqual(l.anchor, "bottom")
        XCTAssertEqual(l.offsetY, -1)
        XCTAssertEqual(l.minZoom, 12)
        XCTAssertNil(l.maxZoom)
        XCTAssertFalse(l.alongLine)
    }

    func testSmallSavedLabelsDrawAtTheFieldFloor() throws {
        let l = try XCTUnwrap(WebMapStyles.parseLabels(json(##"{"labels":{"enabled":true,"template":"{{name}}","size":10,"haloWidth":1}}"##)))
        XCTAssertEqual(l.size, 15)
        XCTAssertEqual(l.haloWidth, 2)
    }

    func testLabelsOffOrEmptyMeanNoLabels() {
        XCTAssertNil(WebMapStyles.parseLabels(json(##"{"opacity":1}"##)))
        XCTAssertNil(WebMapStyles.parseLabels(json(##"{"labels":{"enabled":false,"template":"{{name}}"}}"##)))
        XCTAssertNil(WebMapStyles.parseLabels(json(##"{"labels":{"enabled":true,"template":"  "}}"##)))
    }

    func testALabelTemplateBecomesATextExpression() {
        XCTAssertEqual(WebMapStyles.labelTextExpression("Site {{site_id | upper}}: {{name}}").jsonString,
                       #"["concat","Site ",["upcase",["to-string",["get","site_id"]]],": ",["to-string",["get","name"]]]"#)
        XCTAssertEqual(WebMapStyles.labelTextExpression("{{ name }}").jsonString, #"["concat",["to-string",["get","name"]]]"#)
        XCTAssertEqual(WebMapStyles.labelTextExpression("Plain"), .string("Plain"))
        XCTAssertEqual(WebMapStyles.labelTextExpression("{{pop | number}}").jsonString,
                       #"["concat",["to-string",["to-number",["get","pop"]]]]"#)
    }

    func testALayerWithLabelsKeepsThemAndFlipsThemWithTheLayer() throws {
        let look = json(##"{"style":{"point":{"color":"#ff0000"}},"labels":{"enabled":true,"template":"{{name}}"}}"##)
        let refs = [MapLayerRef(dataLayerId: "d", layerKey: "k", title: nil, visible: true, look: look)]
        let local = [LocalLayer(dataLayerId: "d", layerKey: "k", label: "L", geometryType: "Point")]
        let spec = MapDescriptors.orderLayers(refs: refs, local: local)[0]
        XCTAssertEqual(spec.paint.labels?.template, "{{name}}")
        XCTAssertTrue(spec.visibilityLayerIds.contains(spec.labelId))
        XCTAssertFalse(spec.styleLayerIds.contains(spec.labelId))
    }

    func testGlyphsComeFromThePortalOrigin() {
        XCTAssertEqual(MapRepository.glyphsUrl(apiBase: "https://demo.example.org/api/"),
                       "https://demo.example.org/basemap/fonts/{fontstack}/{range}.pbf")
    }
}
