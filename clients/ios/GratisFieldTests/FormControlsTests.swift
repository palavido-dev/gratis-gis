// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class FormControlsTests: XCTestCase {
    private func integer(min: Double?, max: Double?) -> FormQuestion {
        var q = FormQuestion(id: "n", type: "integer", kind: .integer, label: "Count")
        q.min = min
        q.max = max
        return q
    }

    func testOnlyASmallBoundedWholeNumberRangeGetsAStepper() {
        XCTAssertEqual(TextQuestionView.stepRange(integer(min: 0, max: 10)), 0...10)
        XCTAssertEqual(TextQuestionView.stepRange(integer(min: 1, max: 101)), 1...101)
        XCTAssertNil(TextQuestionView.stepRange(integer(min: 0, max: 101)))
        XCTAssertNil(TextQuestionView.stepRange(integer(min: 5, max: 5)))
        XCTAssertNil(TextQuestionView.stepRange(integer(min: nil, max: 10)))
        var number = integer(min: 0, max: 10)
        number.kind = .number
        XCTAssertNil(TextQuestionView.stepRange(number))
    }

    func testSteppingStartsAtAnEndAndStaysInsideTheRange() {
        let range = 0...10
        XCTAssertEqual(TextQuestionView.stepped("", by: 1, in: range), "0")
        XCTAssertEqual(TextQuestionView.stepped("", by: -1, in: range), "10")
        XCTAssertEqual(TextQuestionView.stepped("4", by: 1, in: range), "5")
        XCTAssertEqual(TextQuestionView.stepped(" 4 ", by: -1, in: range), "3")
        XCTAssertEqual(TextQuestionView.stepped("10", by: 1, in: range), "10")
        XCTAssertEqual(TextQuestionView.stepped("0", by: -1, in: range), "0")
        XCTAssertEqual(TextQuestionView.stepped("abc", by: 1, in: range), "0")
    }

    func testTheChoiceSearchIgnoresCaseAndKeepsOrder() {
        let choices = ["Oak Street", "Elm Street", "Oakland Ave", "Pine"].map { FormChoice(value: $0, label: $0) }
        XCTAssertEqual(ChoicePickerSheet.filtered(choices, query: "").count, 4)
        XCTAssertEqual(ChoicePickerSheet.filtered(choices, query: " oak ").map(\.value), ["Oak Street", "Oakland Ave"])
        XCTAssertTrue(ChoicePickerSheet.filtered(choices, query: "zzz").isEmpty)
    }
}
