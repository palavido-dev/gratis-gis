// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class PickAnswerTests: XCTestCase {
    private let here = LatLon(lat: 35, lon: -80)

    func testAnAnswerHoldsTheReferenceAndNothingElse() {
        let made = PickAnswer.answer(itemId: "item", layerKey: "layer", featureId: "f1")
        XCTAssertEqual(made.objectValue.map { Set($0.keys) }, ["itemId", "layerKey", "featureId"])
        XCTAssertEqual(PickAnswer.read(made), PickAnswer.Pick(itemId: "item", layerKey: "layer", featureId: "f1"))
    }

    func testReadsTheMarkThePortalWrites() {
        let stored = JSONValue.parse(#"{"itemId":"i","layerKey":"k","featureId":"f","unavailable":true}"#)
        XCTAssertEqual(PickAnswer.read(stored)?.unavailable, true)
        XCTAssertNil(PickAnswer.read(JSONValue.parse(#"{"itemId":"i"}"#)))
        XCTAssertNil(PickAnswer.read(nil))
    }

    func testTheNameIsTheFirstFilledTextOrNumberWithoutSystemKeys() {
        let props = JSONValue.parse(#"{"_global_id":"x","a":"  ","b":null,"c":" Pump 4 ","d":"later"}"#)
        XCTAssertEqual(PickAnswer.label(props), "Pump 4")
        let long = JSONValue.parse(#"{"a":"\#(String(repeating: "x", count: 80))"}"#)
        XCTAssertEqual(PickAnswer.label(long)?.count, 60)
        XCTAssertNil(PickAnswer.label(JSONValue.parse(#"{"_a":"x"}"#)))
    }

    func testAFieldCalledNameWinsAndOtherwiseTheLayersFieldOrderDecidesNotTheStoredKeyOrder() {
        let props = JSONValue.parse(#"{"id":"A-1","asset_type":"Valve","name":"Main valve","d":"2026-01-01"}"#)
        XCTAssertEqual(PickAnswer.label(props, order: ["asset_type", "id", "name"]), "Main valve")
        let plain = JSONValue.parse(#"{"id":"A-1","asset_type":"Valve","n":7,"g":"123e4567-e89b-12d3-a456-426614174000"}"#)
        XCTAssertEqual(PickAnswer.label(plain, order: ["asset_type", "id"]), "Valve")
        XCTAssertEqual(PickAnswer.label(plain, order: ["id", "asset_type"]), "A-1")
        XCTAssertNil(PickAnswer.label(JSONValue.parse(#"{"n":7,"ok":true}"#)))
    }

    func testTheListIsNearestFirstAndFeaturesWithoutAPlaceComeLast() {
        let all = [
            PickAnswer.Candidate(id: "far", name: "Far", at: LatLon(lat: 35.5, lon: -80)),
            PickAnswer.Candidate(id: "none", name: "None", at: nil),
            PickAnswer.Candidate(id: "near", name: "Near", at: LatLon(lat: 35.001, lon: -80)),
        ]
        XCTAssertEqual(PickAnswer.rank(all, query: "", near: here).map(\.id), ["near", "far", "none"])
        XCTAssertEqual(PickAnswer.rank(all, query: "", near: nil).map(\.id), ["far", "near", "none"])
    }

    func testSearchMatchesNamesAndValuesAndIsCappedToTheLimit() {
        let all = (1...80).map { PickAnswer.Candidate(id: "\($0)", name: "Hydrant \($0)", at: nil, haystack: $0 == 7 ? "needs paint" : "") }
        XCTAssertEqual(PickAnswer.rank(all, query: "PAINT", near: nil).map(\.id), ["7"])
        XCTAssertEqual(PickAnswer.rank(all, query: "", near: nil).count, PickAnswer.listLimit)
    }

    func testAFeatureGetsAPlaceFromItsGeometry() {
        let g = JSONValue.parse(#"{"type":"LineString","coordinates":[[-80,35],[-80,36]]}"#)
        XCTAssertEqual(PickAnswer.representativePoint(g)?.lat ?? 0, 35.5, accuracy: 1e-9)
        XCTAssertNil(PickAnswer.representativePoint(nil))
    }

    func testThePortalsSearchAndPageAnswersBothBecomeCandidates() {
        let body = Data(#"{"results":[{"id":"a","properties":{"name":"Valve"},"point":[-80,35]}],"features":[{"id":"b","properties":{"name":"Hydrant"},"geometry":{"type":"Point","coordinates":[-80,36]}}]}"#.utf8)
        let found = PickSource.parseOnline(body, order: [])
        XCTAssertEqual(found.map(\.id), ["a", "b"])
        XCTAssertEqual(found.map(\.name), ["Valve", "Hydrant"])
        XCTAssertEqual(found[1].at?.lat, 36)
    }

    func testEverySharedSearchTextCaseGivesTheSameTextAsAndroid() throws {
        var url = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { url.deleteLastPathComponent() }
        let text = try String(contentsOf: url.appendingPathComponent("fixtures/pick-search-text-cases.json"), encoding: .utf8)
        guard case .array(let cases)? = JSONValue.parse(text)?["cases"] else { return XCTFail("no cases") }
        XCTAssertGreaterThanOrEqual(cases.count, 6)
        for c in cases {
            var fields: [String] = []
            if case .array(let names)? = c["fields"] { fields = names.compactMap { $0.stringValue } }
            let why = c["why"]?.stringValue ?? ""
            XCTAssertEqual(PickAnswer.searchText(c["properties"], order: fields), c["expected"]?.stringValue, why)
            // The index and the portal's answer both use the same rule.
            guard let props = c["properties"] else { continue }
            let feature = JSONValue.object(["type": .string("Feature"), "geometry": .null, "properties": props]).jsonString
            XCTAssertEqual(PickSource.localCandidate("id", feature, fields)?.haystack, c["expected"]?.stringValue, why)
        }
    }

    func testEverySharedNameCaseGivesTheSameNameAsTheWebAndAndroid() throws {
        var url = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { url.deleteLastPathComponent() }
        let text = try String(contentsOf: url.appendingPathComponent("fixtures/feature-name-cases.json"), encoding: .utf8)
        guard case .array(let cases)? = JSONValue.parse(text)?["cases"] else { return XCTFail("no cases") }
        XCTAssertGreaterThan(cases.count, 10)
        for c in cases {
            // The shared cases list the layer's fields as plain names.
            var fields: [String] = []
            if case .array(let names)? = c["fields"] { fields = names.compactMap { $0.stringValue } }
            XCTAssertEqual(PickAnswer.label(c["properties"], order: fields), c["expected"]?.stringValue, c["why"]?.stringValue ?? "")
        }
    }
}
