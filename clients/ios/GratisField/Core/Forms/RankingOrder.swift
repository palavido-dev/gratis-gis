// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The ranked values of a ranking question, as the web keeps them: only the choices the person ranked, in the order they
/// placed them. A value that appears twice is dropped. A value that is no longer one of the choices (the author removed
/// it) is kept: the engine refuses the whole answer for it, so the person has to see it to take it out. Likewise an
/// answer longer than a maximum that was lowered later stays whole; nothing is cut. Mirrors Android's `RankingOrder`.
enum RankingOrder {
    /// `stored` without repeats, in stored order.
    static func of(_ question: FormQuestion, _ stored: [String]) -> [String] {
        var seen = Set<String>()
        return stored.filter { seen.insert($0).inserted }
    }

    /// True when `value` is one of the question's choices now.
    static func isChoice(_ question: FormQuestion, _ value: String) -> Bool { question.choices.contains { $0.value == value } }

    /// How many choices can be ranked: the author's cap, or all of them.
    static func cap(_ question: FormQuestion) -> Int { max(0, question.maxRanked ?? question.choices.count) }

    /// `value` added at the end, unless it is ranked already, is not a choice, or the cap is reached.
    static func add(_ question: FormQuestion, _ ranked: [String], _ value: String) -> [String] {
        if ranked.contains(value) || !question.choices.contains(where: { $0.value == value }) || ranked.count >= cap(question) { return ranked }
        return ranked + [value]
    }

    static func remove(_ ranked: [String], _ value: String) -> [String] { ranked.filter { $0 != value } }

    /// The item at `from` moved to `to`; the list comes back as it was when either is outside it.
    static func move(_ ranked: [String], from: Int, to: Int) -> [String] {
        guard ranked.indices.contains(from), ranked.indices.contains(to), from != to else { return ranked }
        var out = ranked
        out.insert(out.remove(at: from), at: to)
        return out
    }
}
