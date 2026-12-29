// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class WebOnlyQuestionsTests: XCTestCase {
    private func model() -> FormModel {
        guard case .object(let schema)? = JSONValue.parse("""
        {"title":"T","questions":[
          {"id":"a","type":"text","label":"A"},
          {"id":"v","type":"matrix-multi","label":"Clip"},
          {"id":"m","type":"matrix-dropdown","label":"Grid"},
          {"id":"t","type":"route","label":"Route walked"},
          {"id":"h","type":"matrix-multi","label":"Hidden clip"}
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

    func testARequiredPathIsNotAWebRowNowThatThePhoneCanDrawOne() {
        guard case .object(let schema)? = JSONValue.parse("""
        {"title":"T","questions":[
          {"id":"w","type":"geotrace","label":"Path walked"},
          {"id":"t","type":"route","label":"Route walked"}
        ]}
        """) else { fatalError("bad schema") }
        var snap = FormSnapshot()
        snap.states = states([("w", true, true), ("t", true, true)])
        // The path has its own control; only the route (which no runtime can answer yet) is listed, and it never blocks.
        XCTAssertEqual(WebOnlyQuestions.blocking(WebOnlyQuestions.of(FormModelParser.parse(schema), snap)), [])
        XCTAssertEqual(WebOnlyQuestions.leftBlank(WebOnlyQuestions.of(FormModelParser.parse(schema), snap)), ["Route walked"])
    }

    func testARequiredPickAFeatureIsNotAWebRowNowThatThePhoneCanChooseOne() {
        guard case .object(let schema)? = JSONValue.parse("""
        {"title":"T","questions":[{"id":"p","type":"pick-feature","label":"Asset","sourceItemId":"i"}]}
        """) else { fatalError("bad schema") }
        var snap = FormSnapshot()
        snap.states = states([("p", true, true)])
        XCTAssertEqual(FormModelParser.parse(schema).questions.first?.kind, .pickFeature)
        XCTAssertTrue(WebOnlyQuestions.of(FormModelParser.parse(schema), snap).isEmpty)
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

    func testARankingWhoseListIsNotOnThePhoneIsAWebRowThatWaitsForTheListAndKeepsItsSavedAnswer() {
        guard case .object(let schema)? = JSONValue.parse("""
        {"title":"T","questions":[{"id":"r","type":"ranking","label":"Priorities","pickListId":"p1","choices":[]}]}
        """) else { return XCTFail("bad schema") }
        let model = FormModelParser.parse(schema)
        XCTAssertEqual(model.find("r")?.kind, .unsupported, "never drawn as a ranking with no choices, so no saved value can look removed")
        var snap = FormSnapshot()
        snap.states = states([("r", true, true)])
        let entries = WebOnlyQuestions.of(model, snap)
        XCTAssertEqual(WebOnlyQuestions.waitingForList(entries), ["Priorities"])
        XCTAssertEqual(WebOnlyQuestions.listsWaitedFor(entries), ["p1"])
        // A saved answer stays in the response, untouched.
        snap.response = ["r": .array([.string("a"), .string("b")])]
        XCTAssertTrue(WebOnlyQuestions.of(model, snap).isEmpty)
        XCTAssertEqual(snap.response["r"], .array([.string("a"), .string("b")]))
    }
}
