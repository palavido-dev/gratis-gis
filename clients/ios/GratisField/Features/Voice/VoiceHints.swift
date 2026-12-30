// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What a form shows while voice fills it: the question just set, the next one to answer, and whether voice is on.
/// Same rules as Android's `VoiceHints`.
struct VoiceHints: Equatable {
    var on = false
    var lit: String?
    var next: String?
    static let none = VoiceHints()

    /// The first visible question, in form order, that has no answer yet and that voice can fill (`voiceIds`):
    /// what to say next. Photos, signatures, locations, barcodes, audio, files, calculated and read-only
    /// questions are never named, and neither are questions in repeating groups.
    static func firstUnanswered(_ questions: [FormQuestion], snapshot: FormSnapshot, voiceIds: Set<String>) -> String? {
        for q in questions {
            if snapshot.states[q.id]?.visible == false { continue }
            switch q.kind {
            case .group:
                if let found = firstUnanswered(q.children, snapshot: snapshot, voiceIds: voiceIds) { return found }
            case .repeatGroup:
                continue
            default:
                if !voiceIds.contains(q.id) { continue }
                var empty = true
                switch snapshot.response[q.id] {
                case nil, .some(.null): empty = true
                case .some(.string(let s)): empty = s.isEmpty
                default: empty = false
                }
                if empty && snapshot.states[q.id]?.readOnly != true { return q.id }
            }
        }
        return nil
    }
}
