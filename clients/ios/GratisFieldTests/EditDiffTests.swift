// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class EditDiffTests: XCTestCase {
    private func obj(_ text: String) -> JSONObject {
        guard case .object(let o)? = JSONValue.parse(text) else { fatalError("not an object: \(text)") }
        return o
    }

    private let questions: Set<String> = ["name", "depth", "kind", "notes", "photo"]

    private func diff(_ original: String, _ submitted: String) -> JSONObject {
        EditDiff.changed(original: obj(original), submitted: obj(submitted),
                         isAnswer: { self.questions.contains($0) }, isFiles: { $0 == "photo" })
    }

    func testAClearedTextAnswerIsSentAsNull() {
        XCTAssertEqual(diff(#"{"name":"Pool A","depth":3}"#, #"{"depth":3}"#), ["name": .null])
    }

    func testAClearedNumberAndTheLastChoiceAreSentAsNull() {
        let d = diff(#"{"depth":3,"kind":["a"]}"#, "{}")
        XCTAssertEqual(Set(d.keys), ["depth", "kind"])
        XCTAssertTrue(d.values.allSatisfy { $0 == .null })
    }

    func testAChangedAnswerIsSentAndAnUnchangedOneIsNot() {
        XCTAssertEqual(diff(#"{"name":"Pool A","depth":3}"#, #"{"name":"Pool B","depth":3}"#), ["name": .string("Pool B")])
    }

    func testColumnsTheFormDoesNotShowAndServiceColumnsAreLeftAlone() {
        XCTAssertTrue(diff(#"{"name":"x","legacy_col":"keep","_created_at":"t"}"#, #"{"name":"x"}"#).isEmpty)
    }

    func testFilesAndAlreadyEmptyValuesAreNotNulled() {
        XCTAssertTrue(diff(#"{"photo":[{"name":"a"}],"notes":null}"#, "{}").isEmpty)
    }

    func testAnAnswerAlreadyHiddenWhenTheFormOpenedIsNotNulled() {
        let states = [
            "name": QuestionState(path: "name", id: "name", visible: true, required: false, readOnly: false),
            "notes": QuestionState(path: "notes", id: "notes", visible: false, required: false, readOnly: false),
        ]
        let nullable = EditDiff.nullable(isQuestion: { self.questions.contains($0) }, statesAtOpen: states)
        let hidden = EditDiff.changed(original: obj(#"{"name":"a","notes":"old"}"#), submitted: obj(#"{"name":"a"}"#), isAnswer: nullable)
        XCTAssertTrue(hidden.isEmpty)
        let cleared = EditDiff.changed(original: obj(#"{"name":"a","notes":"old"}"#), submitted: obj("{}"), isAnswer: nullable)
        XCTAssertEqual(Set(cleared.keys), ["name"])
    }
}
