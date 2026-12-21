// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The sound or tone a result calls for. The phone maps these to tones; the text is spoken when read-back is on.
enum VoiceCue: Equatable { case answer, answerCheck, undo, rejected, paused, resumed, none }

/// One answer to write: the question's answer path, its new value (nil clears), and what it was before.
struct AnswerWrite: Equatable {
    var path: String
    var value: JSONValue?
    var previous: JSONValue?
}

/// Which phrase to use and whether it was the recognizer's first guess. A later guess is only a guess.
struct VoiceChosen: Equatable {
    var text: String
    var fallback: Bool
}

/// What to do after one recognised phrase. `writes` go to the form, in order. `speak` is the read-back sentence,
/// `cue` the tone. `done` means the person said the close word. `line` is the short text the screen shows under the mic.
struct VoiceResult: Equatable {
    var writes: [AnswerWrite]
    var cue: VoiceCue
    var speak: String?
    var line: String
    var done = false
    /// "Point" in a hands-free session: save this record and start the next one at the GPS fix.
    var next = false
    /// With `next`: the words said after "point", for the next record's form.
    var carry: String?
}

/// Applies spoken commands to one open form. It owns only the undo history and the paused flag; the answers
/// themselves live in the form's snapshot, so what is on screen is always what is stored. No audio and no
/// UI types here, so it is unit tested with text.
///
/// An answer the person named and the parser matched exactly gets a beep. Anything the parser guessed (a bare
/// value, a spelling slip, a lower recognizer guess) is read aloud with its field name, and so is every rejection,
/// so a wrong or missed value is heard at once. The spoken sentences are worded so that, heard again by the
/// microphone, they parse to nothing.
final class VoiceFormController {
    private let parser: VoiceParser
    private let pointStartsNext: Bool
    private var history: [AnswerWrite] = []
    private let fields: [VoiceField]
    private let labels: [String: String]

    /// Shared with the session's microphone, so "pause" in one form is still paused in the next.
    var paused = false

    init(vocab: VoiceVocabulary, pointStartsNext: Bool = false) {
        parser = VoiceParser(vocab: vocab)
        self.pointStartsNext = pointStartsNext
        fields = vocab.fields
        labels = Dictionary(vocab.fields.map { ($0.id, $0.label) }, uniquingKeysWith: { a, _ in a })
    }

    /// The guess to use: the recognizer's first, unless it holds nothing usable and a later one does.
    func choose(_ alternatives: [String], context: ParseContext) -> VoiceChosen {
        let usable = { (text: String) -> Bool in
            self.parser.parse(text, context: context).contains { if case .unrecognized = $0 { return false } else { return true } }
        }
        if let i = alternatives.firstIndex(where: usable) { return VoiceChosen(text: alternatives[i], fallback: i > 0) }
        return VoiceChosen(text: alternatives.first ?? "", fallback: false)
    }

    /// `fallback`: the phrase is not the recognizer's top guess, so every answer in it is read aloud for checking.
    func handle(_ raw: String, snapshot: FormSnapshot, context: ParseContext, fallback: Bool = false) -> [VoiceResult] {
        let split = parser.parseSplit(raw, context: context, stopAtPoint: pointStartsNext)
        if split.commands.isEmpty { return [] }
        // Within one phrase a question may be answered twice; undo must go back to what was really there before.
        var within: [String: JSONValue?] = [:]
        var out: [VoiceResult] = []
        for c in split.commands {
            guard var r = apply(c, snapshot, &within, fallback) else { continue }
            // The record is being closed for the next point: what was said after "point" goes to that one.
            if r.next { r.carry = split.tail }
            out.append(r)
            if r.next { break }
        }
        return out
    }

    private func current(_ path: String, _ snapshot: FormSnapshot, _ within: [String: JSONValue?]) -> JSONValue? {
        if let w = within[path] { return w }
        return snapshot.response[path]
    }

    private func apply(_ c: VoiceCommand, _ snapshot: FormSnapshot, _ within: inout [String: JSONValue?], _ fallback: Bool) -> VoiceResult? {
        if paused && c != .resume { return nil }
        switch c {
        case .answer(let a):
            let path = a.field.id
            let before = current(path, snapshot, within)
            let write = AnswerWrite(path: path, value: a.value, previous: before)
            within[path] = .some(a.value)
            history.append(write)
            let guessed = a.quality == .fuzzy || a.assumed || fallback
            let said = "\(a.field.label) set to \(a.shown)"
            return VoiceResult(
                writes: [write],
                cue: guessed ? .answerCheck : .answer,
                // A named, exact answer is a beep; the value is on the form. A guess is read aloud so a wrong one is heard.
                speak: guessed ? said : nil,
                line: a.assumed ? "\(said) (assumed \(a.field.label))" : said)
        case .undo:
            guard let step = history.popLast() else {
                return VoiceResult(writes: [], cue: .rejected, speak: "no earlier answer to take back", line: "No earlier answer to take back")
            }
            let label = labels[step.path] ?? step.path
            if current(step.path, snapshot, within) != step.value {
                // The person has since changed it by hand: their edit is not undone.
                return VoiceResult(writes: [], cue: .rejected, speak: "\(label) was changed by hand, left as it is", line: "\(label) was changed by hand")
            }
            within[step.path] = .some(step.previous)
            return VoiceResult(writes: [AnswerWrite(path: step.path, value: step.previous, previous: step.value)],
                               cue: .undo, speak: "took back \(label)", line: "Took back \(label)")
        case .repeatBack:
            // What the form holds now, hand answers included, with the pick-list label and not its stored code.
            let parts = fields.compactMap { f -> String? in
                guard let v = current(f.id, snapshot, within), let text = describe(f, v), !text.isEmpty else { return nil }
                return "\(f.label) set to \(text)"
            }
            let text = parts.isEmpty ? "nothing answered yet" : parts.joined(separator: ". ")
            return VoiceResult(writes: [], cue: .none, speak: text, line: text)
        // Nothing is confirmed here: the form says "saved" only once the save has really worked.
        case .done:
            return VoiceResult(writes: [], cue: .none, speak: nil, line: "Saving", done: true)
        case .pause:
            paused = true
            return VoiceResult(writes: [], cue: .paused, speak: nil, line: "Paused. Say resume.")
        case .resume:
            paused = false
            return VoiceResult(writes: [], cue: .resumed, speak: nil, line: "Listening")
        case .newPoint:
            if pointStartsNext {
                return VoiceResult(writes: [], cue: .none, speak: nil, line: "Saving, next point", done: true, next: true)
            }
            return VoiceResult(writes: [], cue: .rejected, speak: "that one is for the map", line: "Point is for the map")
        case .note:
            return VoiceResult(writes: [], cue: .rejected, speak: "this form has no place for a remark", line: "This form has no note field")
        case .unrecognized(let text, let reason):
            let said = text.split(separator: " ").prefix(6).joined(separator: " ")
            return VoiceResult(writes: [], cue: .rejected, speak: "not understood, \(said), \(reason), say it again", line: "Not understood: \(said) (\(reason))")
        }
    }

    /// How a stored answer reads aloud: the label of a pick-list entry, yes or no, otherwise the value as written.
    private func describe(_ f: VoiceField, _ v: JSONValue) -> String? {
        switch (f.kind, v) {
        case (.pick, .string(let s)): return f.choices.first { $0.value == s }?.label ?? s
        case (.yesNo, .bool(let b)): return b ? "yes" : "no"
        case (.yesNo, .string(let s)): return s == "true" ? "yes" : (s == "false" ? "no" : s)
        case (_, .string(let s)): return s
        case (_, .bool(let b)): return b ? "true" : "false"
        case (_, .number(let n)): return n == n.rounded(.down) ? String(Int64(n)) : String(n)
        default: return nil
        }
    }

    /// What is spoken when a "done" is refused. Worded so it parses to nothing when heard again.
    static func notSaved(model: FormModel?, errors: [String: String], message: String?) -> String {
        let order = flatIds(model?.questions ?? [])
        func rank(_ path: String) -> Int {
            let id = String(path.prefix { $0 != "[" && $0 != "." })
            return order.firstIndex(of: id) ?? Int.max
        }
        if let first = errors.sorted(by: { (rank($0.key), $0.key) < (rank($1.key), $1.key) }).first {
            let id = String(first.key.prefix { $0 != "[" && $0 != "." })
            let label = model?.find(id)?.label ?? first.key
            return "not saved, \(label), \(first.value)"
        }
        if let message { return "not saved, \(message)" }
        return "not saved, check the form"
    }

    private static func flatIds(_ qs: [FormQuestion]) -> [String] {
        qs.flatMap { [$0.id] + flatIds($0.children) }
    }
}
