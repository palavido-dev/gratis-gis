// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// An image choice's answer, as the web keeps it: the chosen value (a string), or a list of values when the question
/// allows more than one. Tapping the chosen tile of a single choice again clears it. A value that is no longer one of
/// the choices (the author removed it) is kept in the answer and shown so the person can take it out: the engine refuses
/// the whole answer for it. Nothing here depends on the picture. Mirrors Android's `ImageChoices`.
enum ImageChoices {
    /// The values held now, in stored order and without repeats.
    static func held(_ q: FormQuestion, _ stored: JSONValue?) -> [String] {
        let values: [String]
        if q.multi {
            values = AnswerCodec.toChoices(stored)
        } else {
            let text = AnswerCodec.toText(stored)
            values = text.isEmpty ? [] : [text]
        }
        var seen = Set<String>()
        return values.filter { seen.insert($0).inserted }
    }

    static func isChoice(_ q: FormQuestion, _ value: String) -> Bool { q.choices.contains { $0.value == value } }

    /// The values held that are not choices any more, in stored order.
    static func removed(_ q: FormQuestion, _ held: [String]) -> [String] { held.filter { !isChoice(q, $0) } }

    /// The tile at `value` tapped: the answer to store (nil clears).
    static func tap(_ q: FormQuestion, _ held: [String], _ value: String) -> JSONValue? {
        if q.multi { return AnswerCodec.fromChoices(held.contains(value) ? held.filter { $0 != value } : held + [value]) }
        if held == [value] { return nil }
        return AnswerCodec.fromChoice(value)
    }

    /// A held value taken out, as an answer (nil when none are left).
    static func without(_ q: FormQuestion, _ held: [String], _ value: String) -> JSONValue? {
        let rest = held.filter { $0 != value }
        if q.multi { return AnswerCodec.fromChoices(rest) }
        return rest.first.flatMap { AnswerCodec.fromChoice($0) }
    }
}
