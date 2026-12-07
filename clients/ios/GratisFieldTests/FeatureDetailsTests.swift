// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class FeatureDetailsTests: XCTestCase {
    private let fields = """
    [{"name":"issue","type":"string","label":"Issue type","nullable":true},
     {"name":"severity","type":"integer","label":"Severity","nullable":true},
     {"name":"notes","type":"string","label":" ","nullable":true},
     {"name":"gps_accuracy_m","type":"number","label":"GPS accuracy","nullable":true}]
    """

    private func build(_ props: String, geometry: String? = nil, queued: Bool = false) -> FeatureDetails {
        FeatureDetails.build(globalId: "g1", layerLabel: "Trail issue", fieldsJson: fields, properties: JSONValue.parse(props),
                             geometry: geometry.flatMap { JSONValue.parse($0) }, queued: queued, lastEditedAt: nil)
    }

    func testFieldsUseTheLayersLabelsAndOrderAndSkipEmptyAndPlumbing() {
        let d = build(#"{"severity":3,"issue":"Washout","notes":"","gps_accuracy_m":4.2}"#)
        XCTAssertEqual(d.fields, [DetailField(label: "Issue type", value: "Washout"), DetailField(label: "Severity", value: "3")])
    }

    func testABlankLabelFallsBackToTheFieldName() {
        XCTAssertEqual(build(#"{"notes":"Muddy"}"#).fields, [DetailField(label: "notes", value: "Muddy")])
    }

    func testTitleIsANameFieldElseTheFirstTextElseTheLayer() {
        let named = FeatureDetails.title(properties: ["name": .string("Bridge 4"), "issue": .string("x")], order: ["issue", "name"], layerLabel: "L")
        XCTAssertEqual(named, "Bridge 4")
        XCTAssertEqual(build(#"{"issue":"Washout"}"#).title, "Washout")
        XCTAssertEqual(build(#"{"severity":3}"#).title, "Trail issue")
        XCTAssertEqual(build(#"{"issue":"2026-12-02T10:00:00Z"}"#).title, "Trail issue")
    }

    func testAPointShowsItsCoordinatesAndOtherShapesDoNot() {
        XCTAssertEqual(build("{}", geometry: #"{"type":"Point","coordinates":[-117.6791,34.0058]}"#).coordinates, "34.005800, -117.679100")
        XCTAssertNil(build("{}", geometry: #"{"type":"LineString","coordinates":[[0,0],[1,1]]}"#).coordinates)
    }

    func testQueuedIsCarried() { XCTAssertTrue(build("{}", queued: true).queued) }
}
