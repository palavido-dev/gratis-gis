// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One line of a record read back: the question's label and its answer as text.
struct ReadoutRow: Equatable, Identifiable {
    let id: String
    let label: String
    let value: String
    /// Files attached to a photo question; 0 for any other kind.
    var photoCount = 0
}

/// Words the readout needs, supplied by the caller so they are translated.
struct ReadoutWords {
    let yes: String
    let no: String
    let notSet: String
    let photos: (Int) -> String
}

/// The form read in read mode, as Android's `FormReadout`: each question the engine says is visible, in form order
/// with groups flattened, and the record's answer as text (choice labels, not codes). Which questions show is the
/// engine's call (`states`); this only lays the answers out.
enum FormReadout {
    static func rows(questions: [FormQuestion], response: JSONObject, states: [String: QuestionState], words: ReadoutWords) -> [ReadoutRow] {
        questions.flatMap { rowsFor($0, response, states, words) }
    }

    private static func rowsFor(_ q: FormQuestion, _ response: JSONObject, _ states: [String: QuestionState], _ words: ReadoutWords) -> [ReadoutRow] {
        if states[q.id]?.visible == false { return [] }
        switch q.kind {
        case .note, .divider, .skipped, .unsupported:
            return []
        case .group, .page:
            return q.children.flatMap { rowsFor($0, response, states, words) }
        case .photo:
            let n = photoCount(response[q.id])
            return [ReadoutRow(id: q.id, label: q.label, value: n == 0 ? words.notSet : words.photos(n), photoCount: n)]
        default:
            return [ReadoutRow(id: q.id, label: q.label, value: text(q, response[q.id], words))]
        }
    }

    static func photoCount(_ answer: JSONValue?) -> Int {
        if case .array(let items)? = answer { return items.count }
        return 0
    }

    private static func text(_ q: FormQuestion, _ answer: JSONValue?, _ words: ReadoutWords) -> String {
        guard let answer, answer != .null else { return words.notSet }
        let shown: String
        switch q.kind {
        case .boolean:
            if let b = AnswerCodec.toBoolean(answer) { shown = b ? words.yes : words.no } else { shown = AnswerCodec.toText(answer) }
        case .selectOne:
            shown = label(q, AnswerCodec.toText(answer))
        case .selectMany:
            let joined = AnswerCodec.toChoices(answer).map { label(q, $0) }.joined(separator: ", ")
            shown = joined.isEmpty ? AnswerCodec.toText(answer) : joined
        default:
            if case .object = answer { shown = answer.jsonString } else { shown = AnswerCodec.toText(answer) }
        }
        return shown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? words.notSet : shown
    }

    private static func label(_ q: FormQuestion, _ value: String) -> String {
        q.choices.first(where: { $0.value == value })?.label ?? value
    }
}
