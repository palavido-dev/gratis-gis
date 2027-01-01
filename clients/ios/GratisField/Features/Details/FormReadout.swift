// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One line of a record read back: the question's label and its answer as text.
struct ReadoutRow: Equatable, Identifiable {
    let id: String
    let label: String
    let value: String
    /// Files attached to a photo question; 0 for any other kind.
    var photoCount = 0
    /// The files of an audio, file or signature answer, so each can be opened.
    var files: [ReadoutFile] = []
}

/// One file in an answer: where its bytes are, and its name (the extension tells the preview what it is).
struct ReadoutFile: Equatable, Identifiable {
    enum Source: Equatable {
        /// Still on this phone, by its blob id.
        case held(String)
        /// Stored on the portal, by the address the answer holds.
        case stored(String)
    }
    let name: String
    let source: Source
    var id: String {
        switch source {
        case .held(let id): return "held:\(id)"
        case .stored(let url): return "stored:\(url)"
        }
    }
}

/// Words the readout needs, supplied by the caller so they are translated.
struct ReadoutWords {
    let yes: String
    let no: String
    let notSet: String
    /// What a stored file with no name is called.
    var unnamedFile = "File"
    /// An image hotspot's answer: how many points are placed, and how many the question allows.
    var points: (Int, Int) -> String = { n, max in "\(n) / \(max)" }
    /// A sketch's answer is a picture, so the readout says only that there is one.
    var drawing = "Drawing"
    /// A path or area in words ("12 points, 124 m"), or nil when the answer holds no shape this phone can read.
    var shape: (_ type: String, _ answer: JSONValue) -> String? = { _, _ in nil }
    /// What stands for a path or area saved in a way this phone cannot read.
    var shapeUnreadable = "Saved"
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
        case .note, .divider, .skipped, .unsupported, .imageDisplay:
            return []
        case .group, .page:
            return q.children.flatMap { rowsFor($0, response, states, words, names) }
        case .photo:
            let n = photoCount(response[q.id])
            return [ReadoutRow(id: q.id, label: q.label, value: n == 0 ? words.notSet : words.photos(n), photoCount: n)]
        case .audio, .video, .file, .signature:
            let shown = fileNames(response[q.id], names, words.unnamedFile)
            return [ReadoutRow(id: q.id, label: q.label, value: shown.isEmpty ? words.notSet : shown.joined(separator: ", "),
                               files: files(response[q.id], names, words.unnamedFile))]
        default:
            return [ReadoutRow(id: q.id, label: q.label, value: text(q, response[q.id], words))]
        }
    }

    /// The file names an audio, file or signature answer holds: a stored file is a descriptor with a name; a file still on
    /// this phone is an id, read through `names`.
    static func fileNames(_ answer: JSONValue?, _ names: [String: String], _ unnamed: String = "File") -> [String] {
        var list = answer
        if case .string(let text)? = list { list = JSONValue.parse(text) ?? list }
        guard case .array(let items)? = list else { return [] }
        return items.compactMap { item -> String? in
            switch item {
            case .object(let o): return o["name"]?.stringValue ?? o["fileName"]?.stringValue ?? unnamed
            case .string(let id): return names[id]
            default: return nil
            }
        }
    }

    /// The same files as `fileNames`, with where each one's bytes are, so a tap can open it.
    static func files(_ answer: JSONValue?, _ names: [String: String], _ unnamed: String = "File") -> [ReadoutFile] {
        var list = answer
        if case .string(let text)? = list { list = JSONValue.parse(text) ?? list }
        guard case .array(let items)? = list else { return [] }
        return items.compactMap { item -> ReadoutFile? in
            switch item {
            case .object(let o):
                guard let url = o["url"]?.stringValue, !url.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
                return ReadoutFile(name: o["name"]?.stringValue ?? o["fileName"]?.stringValue ?? unnamed, source: .stored(url))
            case .string(let id):
                return names[id].map { ReadoutFile(name: $0, source: .held(id)) }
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
        case .acknowledge:
            if !AnswerCodec.toAcknowledged(answer) { return words.notSet }
            shown = words.yes
        case .name:
            let parts = AnswerCodec.toParts(answer)
            shown = nameOrder.compactMap { parts[$0] }.joined(separator: " ")
        case .address:
            let parts = AnswerCodec.toParts(answer)
            shown = addressOrder.compactMap { parts[$0] }.joined(separator: ", ")
        case .selectOne:
            shown = label(q, AnswerCodec.toText(answer))
        case .matrixSingle, .matrixRating, .matrixMulti, .matrixDropdown:
            shown = matrixText(q, answer)
        case .imageHotspot:
            let placed = HotspotPoints.read(answer)
            shown = placed.isEmpty ? "" : words.points(placed.count, HotspotPoints.limit(q))
        case .geotrace, .geoshape, .areaBuffer, .pickFeature, .route:
            shown = words.shape(q.type, answer) ?? words.shapeUnreadable
        case .sketch:
            if case .string(let url) = answer, !url.isEmpty { shown = words.drawing } else { shown = "" }
        case .imageChoice:
            shown = q.multi ? AnswerCodec.toChoices(answer).map { label(q, $0) }.joined(separator: ", ") : label(q, AnswerCodec.toText(answer))
        case .selectMany, .ranking:
            let joined = AnswerCodec.toChoices(answer).map { label(q, $0) }.joined(separator: ", ")
            shown = joined.isEmpty ? AnswerCodec.toText(answer) : joined
        default:
            if case .object = answer { shown = answer.jsonString } else { shown = AnswerCodec.toText(answer) }
        }
        return shown.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? words.notSet : shown
    }

    /// A grid answer as "Row: choice" lines, in the form's own row order, then rows the form no longer has by their id.
    static func matrixText(_ q: FormQuestion, _ answer: JSONValue) -> String {
        let stored = AnswerCodec.toRows(answer)
        let known = Set(q.rows.map(\.id))
        let ordered = q.rows.map { ($0.id, $0.label) } + stored.keys.filter { !known.contains($0) }.sorted().map { ($0, $0) }
        return ordered.compactMap { id, rowLabel -> String? in
            guard let cell = stored[id] else { return nil }
            let shown: String
            switch cell {
            case .string(let s):
                shown = q.kind == .matrixSingle ? (q.columns.first(where: { $0.value == s })?.label ?? s) : s
            case .number(let n):
                shown = n == n.rounded() && abs(n) < 1e15 ? String(Int(n)) : String(n)
            case .array(let items):
                // Several choices: the column labels in the order they were chosen.
                shown = items.compactMap { $0.stringValue }.map { v in q.columns.first(where: { $0.value == v })?.label ?? v }.joined(separator: ", ")
            case .object(let cells):
                // A dropdown per column: "Column: choice" for each column that has one, in the form's column order, then others by value.
                let known = Set(q.columns.map(\.value))
                let order = q.columns.map(\.value) + cells.keys.filter { !known.contains($0) }.sorted()
                shown = order.compactMap { cv -> String? in
                    guard let chosen = cells[cv]?.stringValue, !chosen.isEmpty else { return nil }
                    let col = q.columns.first(where: { $0.value == cv })
                    return "\(col?.label ?? cv): \(col?.choices.first(where: { $0.value == chosen })?.label ?? chosen)"
                }.joined(separator: "; ")
            default: return nil
            }
            return shown.isEmpty ? nil : "\(rowLabel): \(shown)"
        }.joined(separator: "\n")
    }

    /// The parts of a name and of an address in the order a person reads them, as the web lays them out.
    static let nameOrder = ["prefix", "first", "middle", "last", "suffix"]
    static let addressOrder = ["street1", "street2", "city", "region", "postal", "country"]

    private static func label(_ q: FormQuestion, _ value: String) -> String {
        q.choices.first(where: { $0.value == value })?.label ?? value
    }
}
