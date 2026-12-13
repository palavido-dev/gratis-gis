// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The Collections search: every word typed has to appear in the title, a tag or the description, in any order and
/// any case. Pure, so it works on the list as it stands offline. The same rule as Android's `CollectionSearch`.
enum CollectionSearch {
    static func words(_ query: String) -> [String] {
        query.lowercased().split(whereSeparator: { $0.isWhitespace }).map(String.init)
    }

    static func matches(_ item: CollectionSummary, words: [String]) -> Bool {
        if words.isEmpty { return true }
        let haystack = ([item.title] + item.tags + [item.description ?? ""]).joined(separator: " ").lowercased()
        return words.allSatisfy { haystack.contains($0) }
    }

    static func filter(_ items: [CollectionSummary], query: String) -> [CollectionSummary] {
        let w = words(query)
        return w.isEmpty ? items : items.filter { matches($0, words: w) }
    }

    /// Only the collections shared to a group (`ids`); everything when no group is chosen (nil).
    static func inGroup(_ items: [CollectionSummary], ids: Set<String>?) -> [CollectionSummary] {
        guard let ids else { return items }
        return items.filter { ids.contains($0.id) }
    }
}
