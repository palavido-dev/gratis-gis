// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// How sure a match is. Fuzzy values are stored but marked, so the form can show them as "check me".
enum VoiceQuality: Equatable {
    case exact, fuzzy
}

enum PickMatch: Equatable {
    case hit(index: Int, quality: VoiceQuality, score: Double)
    case ambiguous(Int, Int)
    case none
}

/// Snaps what was heard to the nearest pick-list entry. Never accepts free text.
enum PickMatcher {
    /// `minScore` 0.7 accepts a spelling slip when the field was named; 0.9 (whole word or start of an entry) is for bare words.
    static func match(_ heard: String, options: [String], minScore: Double = 0.7) -> PickMatch {
        let h = heard.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
        if h.isEmpty { return .none }
        let scored = options.enumerated().map { (i, o) in (index: i, score: score(h, o.lowercased())) }
            .sorted { $0.score > $1.score }
        guard let best = scored.first else { return .none }
        let second = scored.count > 1 ? scored[1] : nil
        if best.score < minScore { return .none }
        if let second, second.score >= minScore, best.score - second.score < 0.05 {
            return .ambiguous(best.index, second.index)
        }
        return .hit(index: best.index, quality: best.score >= 0.92 ? .exact : .fuzzy, score: best.score)
    }

    private static func score(_ heard: String, _ option: String) -> Double {
        if heard == option { return 1.0 }
        // "coyote" alone is enough when it starts exactly one entry (checked by the caller via ranking).
        if option.hasPrefix(heard + " ") || option.split(separator: " ").contains(where: { $0 == heard }) { return 0.9 }
        let d = distance(heard, option)
        return 1.0 - Double(d) / Double(max(heard.count, option.count))
    }

    static func distance(_ a: String, _ b: String) -> Int {
        let a = Array(a), b = Array(b)
        var prev = Array(0...b.count)
        var cur = [Int](repeating: 0, count: b.count + 1)
        if a.isEmpty { return b.count }
        for i in 1...a.count {
            cur[0] = i
            if !b.isEmpty {
                for j in 1...b.count {
                    let cost = a[i - 1] == b[j - 1] ? 0 : 1
                    cur[j] = min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost)
                }
            }
            prev = cur
        }
        return prev[b.count]
    }
}
