// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class ImageChoicesTests: XCTestCase {
    private func question(multi: Bool) -> FormQuestion {
        var q = FormQuestion(id: "q", type: "image-choice", kind: .imageChoice, label: "Q")
        q.multi = multi
        q.choices = [FormChoice(value: "a", label: "Same"), FormChoice(value: "b", label: "Same"), FormChoice(value: "c", label: "Other")]
        return q
    }

    private func strings(_ v: JSONValue?) -> [String] { AnswerCodec.toChoices(v) }

    func testASingleChoiceStoresTheValueAndTheSameTileAgainClearsIt() {
        let q = question(multi: false)
        XCTAssertEqual(ImageChoices.tap(q, [], "a"), .string("a"))
        XCTAssertNil(ImageChoices.tap(q, ["a"], "a"))
        XCTAssertEqual(ImageChoices.tap(q, ["a"], "b"), .string("b"))
    }

    func testAMultipleChoiceStoresValuesInTheOrderTheyWerePickedAndATapRemovesOne() {
        let q = question(multi: true)
        XCTAssertEqual(strings(ImageChoices.tap(q, ["b"], "a")), ["b", "a"])
        XCTAssertEqual(strings(ImageChoices.tap(q, ["b", "a"], "b")), ["a"])
        XCTAssertNil(ImageChoices.tap(q, ["a"], "a"))
    }

    func testTwoChoicesWithTheSameLabelAreToldApartByValue() {
        let q = question(multi: true)
        XCTAssertEqual(ImageChoices.held(q, .array([.string("a"), .string("b")])), ["a", "b"])
        XCTAssertEqual(ImageChoices.held(q, .array([.string("b")])), ["b"])
    }

    func testHeldValuesReadTheStoredShapeOfEachKindAndDropRepeats() {
        XCTAssertEqual(ImageChoices.held(question(multi: false), .string("c")), ["c"])
        XCTAssertEqual(ImageChoices.held(question(multi: false), nil), [])
        XCTAssertEqual(ImageChoices.held(question(multi: false), .null), [])
        XCTAssertEqual(ImageChoices.held(question(multi: false), .string("")), [])
        XCTAssertEqual(ImageChoices.held(question(multi: true), .array([.string("a"), .string("a")])), ["a"])
    }

    func testAValueTheAuthorRemovedIsKeptShownAndCanBeTakenOut() {
        let q = question(multi: true)
        let held = ImageChoices.held(q, .array([.string("a"), .string("gone")]))
        XCTAssertEqual(held, ["a", "gone"])
        XCTAssertEqual(ImageChoices.removed(q, held), ["gone"])
        XCTAssertTrue(ImageChoices.isChoice(q, "a"))
        XCTAssertEqual(strings(ImageChoices.without(q, held, "gone")), ["a"])
        XCTAssertNil(ImageChoices.without(q, ["gone"], "gone"))
        XCTAssertNil(ImageChoices.without(question(multi: false), ["gone"], "gone"))
    }
}
