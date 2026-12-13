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
    /// `names` maps the id of a file still on this phone (a queued record's) to its file name, so an answer that holds
    /// ids reads as names.
    static func rows(questions: [FormQuestion], response: JSONObject, states: [String: QuestionState], words: ReadoutWords,
                     names: [String: String] = [:]) -> [ReadoutRow] {
        questions.flatMap { rowsFor($0, response, states, words, names) }
    }

    private static func rowsFor(_ q: FormQuestion, _ response: JSONObject, _ states: [String: QuestionState], _ words: ReadoutWords,
                                _ names: [String: String]) -> [ReadoutRow] {
        if states[q.id]?.visible == false { return [] }
        switch q.kind {
        case .note, .divider, .skipped, .unsupported:
            return []
        case .group, .page:
            return q.children.flatMap { rowsFor($0, response, states, words, names) }
        case .photo:
            let n = photoCount(response[q.id])
            return [ReadoutRow(id: q.id, label: q.label, value: n == 0 ? words.notSet : words.photos(n), photoCount: n)]
        case .audio, .file, .signature:
            let shown = fileNames(response[q.id], names)
            return [ReadoutRow(id: q.id, label: q.label, value: shown.isEmpty ? words.notSet : shown.joined(separator: ", "))]
        default:
            return [ReadoutRow(id: q.id, label: q.label, value: text(q, response[q.id], words))]
        }
    }

    /// The file names an audio, file or signature answer holds: a stored file is a descriptor with a name; a file still on
    /// this phone is an id, read through `names`.
    static func fileNames(_ answer: JSONValue?, _ names: [String: String]) -> [String] {
        var list = answer
        if case .string(let text)? = list { list = JSONValue.parse(text) ?? list }
        guard case .array(let items)? = list else { return [] }
        return items.compactMap { item -> String? in
            switch item {
            case .object(let o): return o["name"]?.stringValue ?? o["fileName"]?.stringValue ?? "File"
            case .string(let id): return names[id]
            default: return nil
            }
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
