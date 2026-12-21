// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

enum VoiceKind: Equatable { case number, integer, pick, yesNo, text }

/// A question a person can fill by voice. `id` is the question id, which is also its response path.
struct VoiceField: Equatable {
    var id: String
    var label: String
    /// What the person says to name it: the label, lowercased, with punctuation gone.
    var spoken: String
    var kind: VoiceKind
    var choices: [FormChoice] = []
    var min: Double?
    var max: Double?
}

/// The words a collection's own form lets a person say: its field names and its pick-list entries. Built
/// from the parsed form, so no setting is needed. Questions that voice cannot fill sensibly (dates, photos,
/// locations, signatures, repeating groups) are left out and stay on the screen.
struct VoiceVocabulary {
    /// Recognizers take a limited number of hints; the field names come first so they are never the ones cut.
    static let maxHints = 300
    static let empty = VoiceVocabulary(allFields: [])

    /// Two questions with the same spoken name cannot be told apart by voice, so neither is offered: they stay
    /// on the screen rather than the wrong one being filled.
    let fields: [VoiceField]
    /// Single words of the field names: the words the parser corrects near misses and plurals toward.
    let fieldWords: Set<String>
    /// Every word of every pick-list entry. These are never "corrected" into a field name.
    let choiceWords: Set<String>
    /// The phrases the recognizer is asked to expect (iOS contextual strings).
    let hints: [String]

    init(allFields: [VoiceField]) {
        var counts: [String: Int] = [:]
        for f in allFields { counts[f.spoken, default: 0] += 1 }
        let kept = allFields.filter { counts[$0.spoken] == 1 }
        fields = kept
        fieldWords = Set(kept.flatMap { $0.spoken.split(separator: " ").map(String.init) })
        choiceWords = Set(kept.flatMap { f in f.choices.flatMap { Self.spokenOf($0.label).split(separator: " ").map(String.init) } })
        var seen = Set<String>()
        let all = kept.map { $0.spoken }
            + ["point", "undo", "scratch that", "repeat", "reread", "read back", "done", "save", "submit", "pause", "resume", "note", "yes", "no"]
            + kept.flatMap { f in f.choices.map { Self.spokenOf($0.label) } }
        hints = Array(all.filter { seen.insert($0).inserted }.prefix(Self.maxHints))
    }

    func field(_ id: String) -> VoiceField? { fields.first { $0.id == id } }

    static func from(_ model: FormModel) -> VoiceVocabulary { VoiceVocabulary(allFields: collect(model.questions)) }

    static func spokenOf(_ label: String) -> String {
        label.lowercased()
            .replacingOccurrences(of: "[^\\p{L}\\p{N}]+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespaces)
    }

    private static func collect(_ questions: [FormQuestion]) -> [VoiceField] {
        questions.flatMap { q -> [VoiceField] in
            switch q.kind {
            // A plain group's children have answer paths of their own; a repeating group's entries do not make
            // sense by voice (which entry?), so they are skipped.
            case .group: return collect(q.children)
            // The engine fills a calculated question; a person does not.
            case .number: return q.calculated ? [] : one(q, .number)
            case .integer: return q.calculated ? [] : one(q, .integer)
            case .boolean: return one(q, .yesNo)
            case .selectOne: return q.choices.isEmpty ? [] : one(q, .pick)
            case .text, .multiline: return one(q, .text)
            default: return []
            }
        }
    }

    private static func one(_ q: FormQuestion, _ kind: VoiceKind) -> [VoiceField] {
        let spoken = spokenOf(q.label)
        if spoken.isEmpty { return [] }
        return [VoiceField(id: q.id, label: q.label, spoken: spoken, kind: kind, choices: q.choices, min: q.min, max: q.max)]
    }
}
