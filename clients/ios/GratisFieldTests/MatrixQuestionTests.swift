// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class MatrixQuestionTests: XCTestCase {
    private func parse(_ text: String) -> FormModel {
        guard case .object(let o)? = JSONValue.parse(text) else { fatalError("not an object") }
        return FormModelParser.parse(o)
    }

    func testAGridNeedsItsRowsAndASingleChoiceGridItsColumnsToo() {
        let model = parse("""
        {"title":"T","questions":[
          {"id":"s","type":"matrix-single","label":"S","rows":[{"id":"r1","label":"Row 1"}],"columns":[{"value":"a","label":"A"}],"perRowRequired":true},
          {"id":"s2","type":"matrix-single","label":"S2","rows":[{"id":"r1","label":"Row 1"}]},
          {"id":"r","type":"matrix-rating","label":"R","rows":[{"id":"r1","label":"Row 1"},{"id":"r2"}],"max":4,"shape":"heart"},
          {"id":"r2","type":"matrix-rating","label":"R2"}]}
        """)
        XCTAssertEqual(model.find("s")?.kind, .matrixSingle)
        XCTAssertEqual(model.find("s")?.perRowRequired, true)
        XCTAssertEqual(model.find("s")?.columns.first?.label, "A")
        XCTAssertEqual(model.find("s2")?.kind, .unsupported)
        XCTAssertEqual(model.find("r")?.kind, .matrixRating)
        XCTAssertEqual(model.find("r")?.rows.map(\.label), ["Row 1", "r2"])
        XCTAssertEqual(model.find("r")?.perRowRequired, false)
        XCTAssertEqual(model.find("r2")?.kind, .unsupported)
    }

    func testAGridAnswerKeepsEveryRowKeyAndDropsEmptyOnes() {
        let stored: JSONValue = .object(["r1": .string("a"), "gone": .number(3), "blank": .string("")])
        let rows = AnswerCodec.toRows(stored)
        XCTAssertEqual(Set(rows.keys), ["r1", "gone"])
        var next = rows
        next["r1"] = nil
        next["r2"] = .string("b")
        guard case .object(let back)? = AnswerCodec.fromRows(next) else { return XCTFail("no answer") }
        XCTAssertEqual(Set(back.keys), ["gone", "r2"])
        XCTAssertNil(AnswerCodec.fromRows([:]))
        XCTAssertTrue(AnswerCodec.toRows(nil).isEmpty)
    }

    func testAGridReadsAsRowAndChoiceLinesAndKeepsARemovedRowByItsId() {
        let model = parse("""
        {"title":"A","questions":[
          {"id":"g","type":"matrix-single","label":"Grid","rows":[{"id":"r1","label":"Pump"},{"id":"r2","label":"Valve"}],
           "columns":[{"value":"ok","label":"Working"},{"value":"bad","label":"Broken"}]},
          {"id":"h","type":"matrix-rating","label":"Rate","rows":[{"id":"x","label":"Staff"}]}]}
        """)
        let response: JSONObject = [
            "g": .object(["r2": .string("bad"), "r1": .string("ok"), "old": .string("ok")]),
            "h": .object(["x": .number(4)]),
        ]
        let words = ReadoutWords(yes: "Yes", no: "No", notSet: "Not set", photos: { "\($0)" })
        let rows = FormReadout.rows(questions: model.questions, response: response, states: [:], words: words)
        XCTAssertEqual(rows.first(where: { $0.id == "g" })?.value, "Pump: Working\nValve: Broken\nold: Working")
        XCTAssertEqual(rows.first(where: { $0.id == "h" })?.value, "Staff: 4")
    }
}
