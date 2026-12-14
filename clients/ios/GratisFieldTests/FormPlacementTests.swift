// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class FormPlacementTests: XCTestCase {
    private func obj(_ text: String) -> JSONObject {
        guard case .object(let o)? = JSONValue.parse(text) else { fatalError("not an object: \(text)") }
        return o
    }

    func testAFormWithNoLocationQuestionGetsARequiredOneFirst() {
        let out = FormPlacement.withLocationQuestion(obj(#"{"title":"T","questions":[{"id":"a","type":"text","label":"A"}]}"#), label: "Location")
        XCTAssertEqual(FormPlacement.questionId(out), FormPlacement.questionId)
        guard case .array(let qs)? = out["questions"] else { return XCTFail("no questions") }
        XCTAssertEqual(qs.count, 2)
        XCTAssertEqual(qs[0]["type"]?.stringValue, "geopoint")
        XCTAssertEqual(qs[0]["required"], .bool(true))
    }

    func testAFormThatNamesItsLocationQuestionKeepsItAndMakesItRequired() {
        let schema = obj(#"{"title":"T","geometryQuestionId":"loc","questions":[{"id":"loc","type":"geopoint","label":"Where"}]}"#)
        let out = FormPlacement.withLocationQuestion(schema, label: "Location")
        XCTAssertEqual(FormPlacement.questionId(out), "loc")
        guard case .array(let qs)? = out["questions"] else { return XCTFail("shape") }
        XCTAssertEqual(qs.count, 1)
        XCTAssertEqual(qs[0]["required"], .bool(true))
    }

    func testANamedQuestionThatIsNotATopLevelGeopointIsReplacedByAnAddedOne() {
        let schema = obj(#"{"title":"T","geometryQuestionId":"loc","questions":[{"id":"g","type":"group","children":[{"id":"loc","type":"geopoint","label":"Where"}]}]}"#)
        let out = FormPlacement.withLocationQuestion(schema, label: "Location")
        XCTAssertEqual(FormPlacement.questionId(out), FormPlacement.questionId)
        guard case .array(let qs)? = out["questions"] else { return XCTFail("shape") }
        XCTAssertEqual(qs.count, 2)
        // The nested geopoint is gone, so its answer cannot be saved as an attribute.
        guard case .array(let kids)? = qs[1]["children"] else { return XCTFail("group") }
        XCTAssertEqual(kids.count, 0)
    }

    func testAnAnswerFilledFromTheReceiverFixIsRecognisedAndTypedCoordinatesAreNot() {
        // "Use my location" writes the fix's own numbers, so the record can carry the fix (and be flagged if it is loose).
        XCTAssertTrue(FormPlacement.matches(.object(["lat": .number(38.5), "lng": .number(-78.25)]), lat: 38.5, lng: -78.25))
        // Typing a different number makes it a hand-placed point with no fix.
        XCTAssertFalse(FormPlacement.matches(.object(["lat": .number(38.5001), "lng": .number(-78.25)]), lat: 38.5, lng: -78.25))
        XCTAssertFalse(FormPlacement.matches(nil, lat: 38.5, lng: -78.25))
    }

    func testTheAnswerBecomesAGeoJsonPoint() {
        let p = FormPlacement.point(from: .object(["lat": .number(38.5), "lng": .number(-78.25)]))
        XCTAssertEqual(p?["type"]?.stringValue, "Point")
        XCTAssertEqual(p?["coordinates"], .array([.number(-78.25), .number(38.5)]))
    }

    func testBadAnswersMakeNoPoint() {
        XCTAssertNil(FormPlacement.point(from: nil))
        XCTAssertNil(FormPlacement.point(from: .object(["lat": .string("x"), "lng": .number(1)])))
        XCTAssertNil(FormPlacement.point(from: .object(["lat": .number(91), "lng": .number(1)])))
        XCTAssertNil(FormPlacement.point(from: .object(["lat": .number(1), "lng": .number(181)])))
    }

    func testOnlyPointLayersCanBePlacedByAQuestion() {
        XCTAssertTrue(FormPlacement.isPointLayer("Point"))
        XCTAssertTrue(FormPlacement.isPointLayer("point"))
        XCTAssertFalse(FormPlacement.isPointLayer("Polygon"))
        XCTAssertFalse(FormPlacement.isPointLayer(nil))
    }

    func testTheParserKeepsTheLocationQuestionWhenAsked() {
        let schema = obj(#"{"title":"T","geometryQuestionId":"loc","questions":[{"id":"loc","type":"geopoint","label":"Where"},{"id":"a","type":"text","label":"A"}]}"#)
        XCTAssertEqual(FormModelParser.parse(schema).questions.map(\.id), ["a"])
        XCTAssertEqual(FormModelParser.parse(schema, keepGeometryQuestion: true).questions.map(\.id), ["loc", "a"])
    }
}
