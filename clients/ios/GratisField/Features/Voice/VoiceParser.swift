// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What one recognised phrase asks for. Pure data: the screen decides what to do with it.
enum VoiceCommand: Equatable {
    case newPoint
    /// Set `field` to `value` (the JSON the form engine stores). `shown` is how it reads back.
    case answer(VoiceAnswer)
    case undo, repeatBack, done, pause, resume
    case note(String)
    /// Nothing was stored. `reason` is a plain sentence the app can speak after "not understood".
    case unrecognized(text: String, reason: String)
}

struct VoiceAnswer: Equatable {
    var field: VoiceField
    var value: JSONValue
    var shown: String
    var heard: String
    var quality: VoiceQuality
    /// True when the person did not name the field and the parser chose it.
    var assumed: Bool
}

/// What the parser needs to know about the open point: the questions already answered (so a bare value goes to
/// the next free one) and, when known, the questions a person can fill right now. A question the engine has
/// hidden or made read-only is not in `writable` and is never filled by voice. Nil `writable` means all are.
struct ParseContext {
    var filled: Set<String> = []
    var writable: Set<String>?

    static func from(filled: Set<String>, states: [QuestionState]) -> ParseContext {
        ParseContext(filled: filled, writable: Set(states.filter { $0.visible && !$0.readOnly }.map { $0.id }))
    }
}

/// What was heard up to and including the first "point", and the words after it (nil when there are none).
struct VoiceSplit {
    var commands: [VoiceCommand]
    var tail: String?
}

/// Turns the words a recognizer returned into commands and answers, against one form's `VoiceVocabulary`.
/// Transcripts in, commands out, no audio and no platform types, so it is unit tested with text.
///
/// Forgiving about what people really do (skip the field name, say a plural, slip a word in), but never about a
/// value: a phrase that is ambiguous or not well formed is rejected with a reason that can be spoken, and
/// nothing is stored. A wrong value that is silently kept is worse than a repeat.
struct VoiceParser {
    let vocab: VoiceVocabulary
    let pointWords: Set<String>

    private let doneWords: Set<String> = ["done", "save", "submit"]
    private let repeatWords: Set<String> = ["repeat", "reread"]
    private var commandWords: Set<String> { Set(["undo", "scratch", "pause", "resume", "note"]).union(repeatWords).union(doneWords) }

    /// Longest field names first, so "point id" is a field and not the command "point".
    private let fieldPhrases: [(words: [String], field: VoiceField)]
    private let numberFields: [VoiceField]

    private static let bareMin = 0.9
    private static let homophones: Set<String> = ["to", "too", "for", "won", "ate"]
    private static let yes: Set<String> = ["yes", "yeah", "yep", "present", "true"]
    private static let no: Set<String> = ["no", "nope", "absent", "false", "not present"]

    init(vocab: VoiceVocabulary, pointWords: Set<String> = ["point"]) {
        self.vocab = vocab
        self.pointWords = pointWords
        // Longest names first; ties keep form order (sorted(by:) is not stable, so the index breaks them).
        var entries: [(index: Int, words: [String], field: VoiceField)] = []
        for (i, f) in vocab.fields.enumerated() {
            let words: [String] = f.spoken.split(separator: " ").map { String($0) }
            entries.append((index: i, words: words, field: f))
        }
        entries.sort { (a: (index: Int, words: [String], field: VoiceField), b: (index: Int, words: [String], field: VoiceField)) -> Bool in
            if a.words.count != b.words.count { return a.words.count > b.words.count }
            return a.index < b.index
        }
        var phrases: [(words: [String], field: VoiceField)] = []
        for e in entries { phrases.append((words: e.words, field: e.field)) }
        fieldPhrases = phrases
        numberFields = vocab.fields.filter { $0.kind == .number || $0.kind == .integer }
    }

    func parse(_ raw: String, context: ParseContext = ParseContext()) -> [VoiceCommand] {
        parseSplit(raw, context: context, stopAtPoint: false).commands
    }

    /// With `stopAtPoint` the phrase is cut at its first "point": the commands before it and the point itself are
    /// parsed, and the words after it come back as `tail` to be said to the next record, which has its own words.
    func parseSplit(_ raw: String, context: ParseContext = ParseContext(), stopAtPoint: Bool) -> VoiceSplit {
        let tokens = tokenize(raw)
        if tokens.isEmpty { return VoiceSplit(commands: [], tail: nil) }
        var out: [VoiceCommand] = []
        var filled = context.filled
        func add(_ c: VoiceCommand) {
            switch c {
            case .newPoint, .done: filled.removeAll()
            case .answer(let a): filled.insert(a.field.id)
            default: break
            }
            out.append(c)
        }
        func tail(from i: Int) -> String? {
            let t = tokens.dropFirst(i).joined(separator: " ")
            return t.isEmpty ? nil : t
        }
        var i = 0
        while i < tokens.count {
            let t = tokens[i]
            if let (f, len) = fieldAt(tokens, i, fuzzy: true) {
                // A field's own name wins over a command word ("point id", "repeat visit").
                var j = i + len
                let exactOnly = f.kind == .text
                while j < tokens.count && !startsKeyword(tokens, j, fuzzy: !exactOnly) { j += 1 }
                var valueTokens = Array(tokens[(i + len)..<j])
                // "count 245 stressed": a number followed by another answer is two answers. Anything else left over
                // after a number makes the whole phrase unusable, so it is rejected and not shortened.
                if (f.kind == .number || f.kind == .integer) && valueTokens.count > 1 {
                    let k = (1...(valueTokens.count - 1)).reversed().first { cut in
                        SpokenNumbers.parse(Array(valueTokens[0..<cut])) != nil && SpokenNumbers.parse(valueTokens) == nil
                            && leftoverIsAnswerOrCommand(valueTokens, cut)
                    }
                    if let k {
                        j = i + len + k
                        valueTokens = Array(valueTokens[0..<k])
                    }
                }
                add(answer(f, valueTokens, context, assumed: false))
                i = j
            } else if pointWords.contains(t) && !pointIsDecimal(tokens, i) {
                add(.newPoint)
                i += 1
                if stopAtPoint { return VoiceSplit(commands: out, tail: tail(from: i)) }
            } else if t == "new", i + 1 < tokens.count, pointWords.contains(tokens[i + 1]) {
                add(.newPoint)
                i += 2
                if stopAtPoint { return VoiceSplit(commands: out, tail: tail(from: i)) }
            } else if t == "undo" {
                add(.undo); i += 1
            } else if t == "scratch" {
                add(.undo); i += (i + 1 < tokens.count && tokens[i + 1] == "that") ? 2 : 1
            } else if repeatWords.contains(t) {
                add(.repeatBack); i += 1
            } else if t == "read", at(tokens, i + 1) == "back" {
                add(.repeatBack); i += 2
            } else if t == "read", at(tokens, i + 1) == "it", at(tokens, i + 2) == "back" {
                add(.repeatBack); i += 3
            } else if doneWords.contains(t) {
                add(.done); i += 1
            } else if t == "pause" {
                add(.pause); i += 1
            } else if t == "resume" {
                add(.resume); i += 1
            } else if t == "note" || t == "notes" {
                add(.note(tokens.dropFirst(i + 1).joined(separator: " "))); i = tokens.count
            } else {
                let start = i
                while i < tokens.count && !startsKeyword(tokens, i, fuzzy: true) { i += 1 }
                if i == start { i += 1 }
                add(bare(Array(tokens[start..<i]), filled, context))
            }
        }
        return VoiceSplit(commands: out, tail: nil)
    }

    private func at(_ tokens: [String], _ i: Int) -> String? { i < tokens.count ? tokens[i] : nil }

    /// Lowercase words. Thousands commas go ("1,200"); a decimal comma ("2,5") stays inside its token, so it is not a number.
    private func tokenize(_ raw: String) -> [String] {
        var s = raw.lowercased()
        func sub(_ pattern: String, _ with: String) {
            s = s.replacingOccurrences(of: pattern, with: with, options: .regularExpression)
        }
        sub("(?<=[0-9]),(?=[0-9]{3}(?![0-9]))", "")
        sub("(?<=[0-9]),(?=[0-9])", "_comma_")
        sub("[,;:!?]", " ")
        sub("(?<=[0-9])%", " percent")
        s = s.replacingOccurrences(of: "re-read", with: "reread")
        return s.split(whereSeparator: { $0.isWhitespace }).map(String.init)
    }

    /// Does the part of `value` from `cut` on start a different answer or command? It is judged in place, with the words before it.
    private func leftoverIsAnswerOrCommand(_ value: [String], _ cut: Int) -> Bool {
        if startsKeyword(value, cut, fuzzy: true) { return true }
        let text = value[cut...].joined(separator: " ")
        return vocab.fields.contains { f in
            guard f.kind == .pick else { return false }
            if case .hit = PickMatcher.match(text, options: f.choices.map { VoiceVocabulary.spokenOf($0.label) }, minScore: Self.bareMin) { return true }
            return false
        }
    }

    /// "point" is a decimal point, not the command, when it sits between number words ("two point five"), right
    /// after a number field's name ("height point five"), or ends a phrase after a number ("height two point",
    /// which was cut off and is rejected rather than starting a new point).
    private func pointIsDecimal(_ tokens: [String], _ i: Int) -> Bool {
        if tokens[i] != "point" || i == 0 { return false }
        let afterNumber = SpokenNumbers.isNumberWord(tokens[i - 1]) || endsNumberFieldName(tokens, i)
        if !afterNumber { return false }
        let last = i + 1 == tokens.count
        return last || SpokenNumbers.isNumberWord(tokens[i + 1])
    }

    private func endsNumberFieldName(_ tokens: [String], _ i: Int) -> Bool {
        numberFields.contains { f in
            let w = f.spoken.split(separator: " ").map(String.init)
            return i - w.count >= 0 && Array(tokens[(i - w.count)..<i]) == w
        }
    }

    /// A run of words with no field name: a number for the next free number field, or a pick-list entry.
    private func bare(_ run: [String], _ filled: Set<String>, _ context: ParseContext) -> VoiceCommand {
        let text = run.joined(separator: " ")
        let n: Double? = (run.count == 1 && Self.homophones.contains(run[0])) ? nil : SpokenNumbers.parse(run)
        if n != nil {
            guard let field = numberFields.first(where: { !filled.contains($0.id) && (context.writable?.contains($0.id) ?? true) }) else {
                return .unrecognized(text: text, reason: "a number, but no number question is open")
            }
            return answer(field, run, context, assumed: true)
        }
        // Without a field name only an exact entry, or a whole word of one, counts. A spelling slip is not enough.
        var hits: [(field: VoiceField, index: Int, quality: VoiceQuality, score: Double)] = []
        for f in vocab.fields {
            if f.kind != .pick || context.writable?.contains(f.id) == false { continue }
            if case .hit(let idx, let q, let score) = PickMatcher.match(text, options: f.choices.map { VoiceVocabulary.spokenOf($0.label) }, minScore: Self.bareMin) {
                hits.append((f, idx, q, score))
            }
        }
        if hits.isEmpty { return .unrecognized(text: text, reason: "no field or command") }
        let top = hits.map { $0.score }.max() ?? 0
        let best = hits.filter { top - $0.score < 0.05 }
        if best.count > 1 {
            return .unrecognized(text: text, reason: "which field, \(best.map { $0.field.label }.joined(separator: " or "))")
        }
        let h = best[0]
        let choice = h.field.choices[h.index]
        return .answer(VoiceAnswer(field: h.field, value: .string(choice.value), shown: choice.label, heard: text, quality: h.quality, assumed: true))
    }

    /// Field names match exactly, as a plural ("conditions"), or one letter off for long names ("hight"). Only
    /// names are corrected, and only where a name is being looked for. Commands match exactly, and pick-list
    /// words never become field names.
    private func wordMatches(_ token: String, _ word: String, fuzzy: Bool) -> Bool {
        if token == word { return true }
        if token == word + "s" { return true }
        if !fuzzy || vocab.choiceWords.contains(token) || SpokenNumbers.isNumberWord(token) { return false }
        return token.count >= 5 && word.count >= 5 && PickMatcher.distance(token, word) <= 1
    }

    private func fieldAt(_ tokens: [String], _ i: Int, fuzzy: Bool) -> (VoiceField, Int)? {
        for (words, f) in fieldPhrases {
            if i + words.count > tokens.count { continue }
            if words.indices.allSatisfy({ k in wordMatches(tokens[i + k], words[k], fuzzy: fuzzy) }) { return (f, words.count) }
        }
        return nil
    }

    private func startsKeyword(_ tokens: [String], _ i: Int, fuzzy: Bool) -> Bool {
        let t = tokens[i]
        if fieldAt(tokens, i, fuzzy: fuzzy) != nil { return true }
        if t == "point" && pointIsDecimal(tokens, i) { return false }
        if pointWords.contains(t) || commandWords.contains(t) || t == "notes" { return true }
        if t == "read" && at(tokens, i + 1) == "back" { return true }
        if t == "read" && at(tokens, i + 1) == "it" && at(tokens, i + 2) == "back" { return true }
        if t == "new", let n = at(tokens, i + 1), pointWords.contains(n) { return true }
        return false
    }

    /// Stores an answer only when the question can be filled now and the value is exactly well formed.
    private func answer(_ field: VoiceField, _ valueTokens: [String], _ context: ParseContext, assumed: Bool) -> VoiceCommand {
        let heard = valueTokens.joined(separator: " ")
        if context.writable?.contains(field.id) == false {
            return .unrecognized(text: "\(field.spoken) \(heard)", reason: "\(field.spoken) is not open on this form right now")
        }
        if valueTokens.isEmpty { return .unrecognized(text: field.spoken, reason: "no value for \(field.spoken)") }
        func make(_ value: JSONValue, _ shown: String, _ heard: String, _ q: VoiceQuality) -> VoiceCommand {
            .answer(VoiceAnswer(field: field, value: value, shown: shown, heard: heard, quality: q, assumed: assumed))
        }
        switch field.kind {
        case .number, .integer:
            guard let n = SpokenNumbers.parse(valueTokens) else {
                return .unrecognized(text: "\(field.spoken) \(heard)", reason: "not a number")
            }
            if field.kind == .integer && n != n.rounded(.down) {
                return .unrecognized(text: "\(field.spoken) \(heard)", reason: "needs a whole number")
            }
            if let lo = field.min, n < lo { return .unrecognized(text: "\(field.spoken) \(heard)", reason: "out of range") }
            if let hi = field.max, n > hi { return .unrecognized(text: "\(field.spoken) \(heard)", reason: "out of range") }
            let whole = n == n.rounded(.down)
            let shown = whole ? String(Int64(n)) : String(n)
            return make(.number(n), shown, heard, .exact)
        case .yesNo:
            if Self.yes.contains(heard) { return make(.bool(true), "yes", heard, .exact) }
            if Self.no.contains(heard) { return make(.bool(false), "no", heard, .exact) }
            return .unrecognized(text: "\(field.spoken) \(heard)", reason: "not a plain yes or no")
        case .pick:
            switch PickMatcher.match(heard, options: field.choices.map { VoiceVocabulary.spokenOf($0.label) }) {
            case .hit(let idx, let q, _):
                let c = field.choices[idx]
                return make(.string(c.value), c.label, heard, q)
            case .ambiguous(let a, let b):
                return .unrecognized(text: "\(field.spoken) \(heard)", reason: "ambiguous, \(field.choices[a].label) or \(field.choices[b].label)")
            case .none:
                return .unrecognized(text: "\(field.spoken) \(heard)", reason: "not on the \(field.spoken) list")
            }
        // Free text keeps what was said, exactly as heard. It is never matched to anything.
        case .text:
            return make(.string(heard), heard, heard, .exact)
        }
    }
}
