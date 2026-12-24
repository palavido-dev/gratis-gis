// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class WebOnlyQuestionsTests: XCTestCase {
    private func model() -> FormModel {
        guard case .object(let schema)? = JSONValue.parse("""
        {"title":"T","questions":[
          {"id":"a","type":"text","label":"A"},
          {"id":"v","type":"video","label":"Clip"},
          {"id":"m","type":"matrix-single","label":"Grid"},
          {"id":"t","type":"geotrace","label":"Route walked"},
          {"id":"h","type":"video","label":"Hidden clip"}
        ]}
        """) else { fatalError("bad schema") }
        return FormModelParser.parse(schema)
    }

    private func states(_ rows: [(String, Bool, Bool)]) -> [String: QuestionState] {
        Dictionary(uniqueKeysWithValues: rows.map { ($0.0, QuestionState(path: $0.0, id: $0.0, visible: $0.2, required: $0.1, readOnly: false)) })
    }

    func testARequiredWebOnlyQuestionBlocksTheFormAndIsNamed() {
        var snap = FormSnapshot()
        snap.states = states([("v", true, true), ("m", false, true), ("t", true, true), ("h", true, false)])
        XCTAssertEqual(WebOnlyQuestions.blocking(WebOnlyQuestions.of(model(), snap)), ["Clip"])
    }

    func testAnOptionalOneAndAnUncapturableRequiredOneAreLeftBlankNotBlocking() {
        var snap = FormSnapshot()
        snap.states = states([("v", true, true), ("m", false, true), ("t", true, true), ("h", true, false)])
        XCTAssertEqual(WebOnlyQuestions.leftBlank(WebOnlyQuestions.of(model(), snap)), ["Grid", "Route walked"])
    }

    func testAHiddenQuestionIsNotListed() {
        var snap = FormSnapshot()
        snap.states = states([("v", false, false), ("m", false, false), ("t", false, false), ("h", true, false)])
        XCTAssertTrue(WebOnlyQuestions.of(model(), snap).isEmpty)
    }

    func testAQuestionThatAlreadyHoldsAnAnswerIsNotListed() {
        var snap = FormSnapshot()
        snap.response = ["v": .string("kept")]
        snap.states = states([("v", true, true)])
        XCTAssertTrue(WebOnlyQuestions.blocking(WebOnlyQuestions.of(model(), snap)).isEmpty)
    }
}
