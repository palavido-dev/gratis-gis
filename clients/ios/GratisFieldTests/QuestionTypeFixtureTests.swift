// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// The shared test form (fixtures/every-question-type.json) holds every question type three times: at the top level,
/// inside a group and inside a repeating group. This reads it through the real parser and checks which entries this
/// app cannot answer against `ios` in docs/question-type-exceptions.json. A gap that is not listed fails, and so does
/// a listed gap that now works, so the list can only shrink. Android has the same test against `android`; the web
/// check is in scripts/check-question-type-parity.mjs.
final class QuestionTypeFixtureTests: XCTestCase {
    /// The repository root, found from this file's own path (the tests run where the sources are checked out).
    private func repoURL(_ path: String) -> URL {
        var url = URL(fileURLWithPath: #filePath)
        for _ in 0..<4 { url.deleteLastPathComponent() }
        return url.appendingPathComponent(path)
    }

    private func object(_ text: String) -> JSONObject {
        guard case .object(let o)? = JSONValue.parse(text) else { fatalError("not an object") }
        return o
    }

    /// Not answerable here: not understood, or understood but never drawn (hidden values are meant not to be).
    private func isGap(_ q: FormQuestion) -> Bool {
        q.kind == .unsupported || (q.kind == .skipped && q.type != "hidden")
    }

    func testTheQuestionsThisAppCannotAnswerAreExactlyTheListedOnes() throws {
        let formText = try String(contentsOf: repoURL("fixtures/every-question-type.json"), encoding: .utf8)
        let model = FormModelParser.parse(object(formText))
        let top = Dictionary(uniqueKeysWithValues: model.questions.filter { $0.kind != .group && $0.kind != .repeatGroup }.map { ($0.type, $0) })
        let group = Dictionary(uniqueKeysWithValues: (model.questions.first { $0.kind == .group }?.children ?? []).map { ($0.type, $0) })
        let rep = Dictionary(uniqueKeysWithValues: (model.questions.first { $0.kind == .repeatGroup }?.children ?? []).map { ($0.type, $0) })
        XCTAssertGreaterThan(top.count, 40)

        var found = Set<String>()
        for (type, q) in top {
            if isGap(q) || (group[type].map(isGap) ?? true) { found.insert(type) }
            else if rep[type].map(isGap) ?? true { found.insert("\(type)@repeat") }
        }
        // Editing a record that may already hold files in its entries leaves them to the web. A situation, not a type.
        var situations = Set<String>()
        let editing = FormModelParser.parse(object(formText), filesInRepeats: false)
        let editGroup = Dictionary(uniqueKeysWithValues: (editing.questions.first { $0.kind == .group }?.children ?? []).map { ($0.type, $0) })
        let editRep = Dictionary(uniqueKeysWithValues: (editing.questions.first { $0.kind == .repeatGroup }?.children ?? []).map { ($0.type, $0) })
        for (type, q) in Dictionary(uniqueKeysWithValues: editing.questions.filter { $0.kind != .group && $0.kind != .repeatGroup }.map { ($0.type, $0) }) {
            if !isGap(q), !(editGroup[type].map(isGap) ?? true), editRep[type].map(isGap) ?? true { situations.insert("\(type)@entry-files-edit") }
        }
        // A select question whose pick list is not on the phone has no choices to show. This is a situation, not a type.
        for type in ["select-one", "select-many"] {
            let bare = FormModelParser.parse(object(#"{"title":"T","questions":[{"id":"q","type":"\#(type)","label":"Q","pickListId":"missing"}]}"#))
            if bare.questions.first?.kind == .unsupported { situations.insert("\(type)@picklist-offline") }
        }

        let listedText = try String(contentsOf: repoURL("docs/question-type-exceptions.json"), encoding: .utf8)
        let listedObject = object(listedText)
        func list(_ value: JSONValue?) -> Set<String> {
            guard case .array(let items)? = value else { return [] }
            return Set(items.compactMap { item -> String? in if case .string(let s) = item { return s } else { return nil } })
        }
        let listed = list(listedObject["ios"])
        var listedSituations = Set<String>()
        if case .object(let sit)? = listedObject["situations"] { listedSituations = list(sit["ios"]) }
        XCTAssertEqual(found.sorted(), listed.sorted(),
                       "Question types this app cannot answer must match docs/question-type-exceptions.json (ios). Unlisted: \(found.subtracting(listed).sorted()). Listed but answerable now: \(listed.subtracting(found).sorted()).")
        XCTAssertEqual(situations.sorted(), listedSituations.sorted(),
                       "Pick-list situations must match docs/question-type-exceptions.json (situations.ios). Unlisted: \(situations.subtracting(listedSituations).sorted()). Listed but fine now: \(listedSituations.subtracting(situations).sorted()).")
    }
}
