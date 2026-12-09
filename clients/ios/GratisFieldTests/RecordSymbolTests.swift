// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class RecordSymbolTests: XCTestCase {
    private func spec(_ kind: GeometryKind, _ renderer: LayerRenderer) -> MapLayerSpec {
        var s = MapLayerSpec(dataLayerId: "dl", layerKey: "issues", title: "Issues", kind: kind, visible: true, color: "#3b7a57", look: nil)
        s.paint.renderer = renderer
        return s
    }

    private let classified = LayerRenderer.uniqueValues(field: "type", categories: [(value: "downed_tree", color: "#dc2626"), (value: "Pothole", color: "#2563eb")])

    private func props(_ json: String) -> [String: JSONValue] { JSONValue.parse(json)?.objectValue ?? [:] }

    func testUniqueValuesGiveTheClassColourAndValue() {
        let s = RecordSymbols.of(spec(.point, classified), props(#"{"type":"downed_tree"}"#))
        XCTAssertEqual(s.color, "#dc2626")
        XCTAssertEqual(s.classValue, "Downed tree")
        XCTAssertEqual(RecordSymbols.of(spec(.point, classified), props(#"{"type":"Pothole"}"#)).classValue, "Pothole")
    }

    func testAValueNoCategoryCoversKeepsTheLayersColourAndNoClass() {
        let s = RecordSymbols.of(spec(.point, classified), props(#"{"type":"other"}"#))
        XCTAssertEqual(s.color, "#3b7a57")
        XCTAssertNil(s.classValue)
        XCTAssertNil(RecordSymbols.plain(spec(.point, classified)).classValue)
    }

    func testClassBreaksPickTheStepColourWithNoClassValue() {
        let sp = spec(.point, .classBreaks(field: "n", stops: [10, 20], colors: ["#111111", "#222222", "#333333"]))
        XCTAssertEqual(RecordSymbols.of(sp, props(#"{"n":9}"#)).color, "#111111")
        XCTAssertEqual(RecordSymbols.of(sp, props(#"{"n":10}"#)).color, "#222222")
        XCTAssertEqual(RecordSymbols.of(sp, props(#"{"n":25}"#)).color, "#333333")
        XCTAssertNil(RecordSymbols.of(sp, props(#"{"n":25}"#)).classValue)
    }

    func testAClassifiedPolygonIsOutlinedInItsClassColour() {
        let s = RecordSymbols.of(spec(.polygon, classified), props(#"{"type":"Pothole"}"#))
        XCTAssertEqual(s.color, "#2563eb")
        XCTAssertEqual(s.strokeColor, "#2563eb")
        XCTAssertEqual(s.kind, .polygon)
    }

    func testTidyOnlyTouchesOneWordCodes() {
        XCTAssertEqual(RecordSymbols.tidy("downed_tree"), "Downed tree")
        XCTAssertEqual(RecordSymbols.tidy("Downed Tree"), "Downed Tree")
        XCTAssertEqual(RecordSymbols.tidy("Needs_review now"), "Needs_review now")
    }

    private func row(_ layer: String, _ label: String, title: String? = nil, cls: String? = nil) -> RecentRow {
        var r = RecentRow(id: "\(layer)-\(title ?? "")", dataLayerId: "dl", layerKey: layer, globalId: "g", layerLabel: label, op: "insert",
                          at: Date(timeIntervalSince1970: 0), lat: nil, lon: nil, state: .sent, title: title)
        r.symbol = cls.map { RecordSymbol(kind: .point, color: "#ff0000", strokeColor: "#ffffff", fillOpacity: 1, classValue: $0) }
        return r
    }

    func testAClassValueHeadsTheRowAndTheTitleMovesDown() {
        let r = row("issues", "Issue reports", title: "Oak St", cls: "Downed tree")
        XCTAssertEqual(RecentModel.headline(r), "Downed tree")
        XCTAssertEqual(RecentModel.subline(r, time: "12:08 PM"), "Oak St · Issue reports · 12:08 PM")
    }

    func testWithoutAClassTheTitleHeadsAndTheLayerFollows() {
        let r = row("issues", "Issue reports", title: "Oak St")
        XCTAssertEqual(RecentModel.headline(r), "Oak St")
        XCTAssertEqual(RecentModel.subline(r, time: "12:08 PM", op: "Added"), "Issue reports · Added · 12:08 PM")
    }

    func testWithNeitherTheLayerNameHeadsAndIsNotRepeated() {
        let r = row("issues", "Issue reports")
        XCTAssertEqual(RecentModel.headline(r), "Issue reports")
        XCTAssertEqual(RecentModel.subline(r, time: "12:08 PM"), "12:08 PM")
    }

    func testFilterChipsNeedTwoLayersAndAStaleFilterShowsEverything() {
        let a = row("a", "A", title: "1"), b = row("b", "B", title: "2")
        XCTAssertEqual(RecentModel.layersOf([a, b, a]).map(\.id), ["dl/a", "dl/b"])
        XCTAssertEqual(RecentModel.filtered([a, b], layerId: "dl/b"), [b])
        XCTAssertEqual(RecentModel.filtered([a, b], layerId: "dl/gone"), [a, b])
        XCTAssertEqual(RecentModel.filtered([a, b], layerId: nil), [a, b])
    }
}

final class ChoiceLabelTests: XCTestCase {
    private let schema: JSONObject = JSONValue.parse(#"""
    {"questions":[
      {"id":"name","type":"text"},
      {"id":"g","type":"group","children":[
        {"id":"type","type":"select_one","choices":[{"value":"downed_tree","label":"Downed tree"},{"value":"pothole"}]}
      ]}
    ]}
    """#)?.objectValue ?? [:]

    func testReadsTheChoicesOfAQuestionEvenInsideAGroup() {
        XCTAssertEqual(ChoiceLabels.labelsOf(schema, field: "type"), ["downed_tree": "Downed tree", "pothole": "pothole"])
    }

    func testAQuestionWithNoChoicesOrNoSuchQuestionGivesNone() {
        XCTAssertEqual(ChoiceLabels.labelsOf(schema, field: "name"), [:])
        XCTAssertEqual(ChoiceLabels.labelsOf(schema, field: "missing"), [:])
    }

    func testTheFormsOwnLabelBeatsTheTidiedCode() {
        var s = MapLayerSpec(dataLayerId: "dl", layerKey: "issues", title: "Issues", kind: .point, visible: true, color: "#3b7a57", look: nil)
        s.paint.renderer = .uniqueValues(field: "type", categories: [(value: "downed_tree", color: "#dc2626")])
        let labels = ["downed_tree": "Downed tree (hazard)"]
        XCTAssertEqual(RecordSymbols.of(s, ["type": .string("downed_tree")], labels: labels).classValue, "Downed tree (hazard)")
        XCTAssertEqual(RecordSymbols.of(s, ["type": .string("downed_tree")]).classValue, "Downed tree")
    }

    func testAQuestionIsMatchedByWhereItWritesNotByItsId() {
        let s = JSONValue.parse(#"""
        {"questions":[
          {"id":"q_other","type":"select_one","bindTo":{"column":"other"},"choices":[{"value":"x","label":"Wrong"}]},
          {"id":"type","type":"select_one","bindTo":{"column":"kind"},"choices":[{"value":"a","label":"Right"}]}
        ]}
        """#)?.objectValue ?? [:]
        XCTAssertEqual(ChoiceLabels.labelsOf(s, field: "kind"), ["a": "Right"])
        XCTAssertEqual(ChoiceLabels.labelsOf(s, field: "type"), [:])
    }

    func testARepeatGroupsChildrenAreIgnored() {
        let s = JSONValue.parse(#"""
        {"questions":[
          {"id":"visits","type":"group","repeat":{"min":0},"children":[
            {"id":"type","type":"select_one","choices":[{"value":"a","label":"Child"}]}
          ]}
        ]}
        """#)?.objectValue ?? [:]
        XCTAssertEqual(ChoiceLabels.labelsOf(s, field: "type"), [:])
    }
}
