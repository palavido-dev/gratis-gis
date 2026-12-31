// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A stable id for each entry of a repeating group while a record is on the phone (Android `EntryIds`). An entry's place
/// in its list changes when another entry is removed, so a recording that finishes later names its entry by id and finds
/// it again.
///
/// The ids are NOT part of the response. They sit beside it, in the form's snapshot, and are written next to the answers
/// only where the phone keeps them (a draft row under `key`, a kept edit under its own `entryIds`), so no answer, check,
/// calculation, comparison or send ever sees them. Keys are group paths with the indices of the groups outside them, for
/// example `visits` and `visits[1].parts`, and each value lists the ids of that group's entries in order.
enum EntryIds {
    /// Where a draft row keeps them, beside the answers. Leading underscore: never an answer.
    static let key = "_entryIds"

    /// Where a draft row keeps the lineage token of its ids (see `newLineage`).
    static let lineageKey = "_entryIdsLineage"

    static func newId() -> String { String(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(12)) }

    /// A token for one family of ids. A form that opens with no usable stored ids makes its own ids and a new token; ids
    /// read from storage bring their token with them. A recording keeps the token it started under, so it can tell whether
    /// the ids of the form it ends in are the ones it knew: only then can "its id is not there" mean the entry was removed.
    static func newLineage() -> String { newId() }

    /// The ids of an answers object stamped by `stamp`; empty when there are none or they cannot be read.
    static func read(_ response: JSONObject) -> [String: [String]] { fromJSON(response[key]) }

    /// The lineage token stamped beside the ids, or nil.
    static func readLineage(_ response: JSONObject) -> String? { lineage(response[lineageKey]) }

    static func lineage(_ value: JSONValue?) -> String? {
        guard let text = value?.stringValue, !text.isEmpty else { return nil }
        return text
    }

    static func strip(_ response: JSONObject) -> JSONObject {
        var out = response
        out.removeValue(forKey: key)
        out.removeValue(forKey: lineageKey)
        return out
    }

    static func stamp(_ response: JSONObject, _ ids: [String: [String]], lineage: String = "") -> JSONObject {
        if ids.values.allSatisfy({ $0.isEmpty }) { return strip(response) }
        var out = strip(response)
        out[key] = toJSON(ids)
        if !lineage.isEmpty { out[lineageKey] = .string(lineage) }
        return out
    }

    static func toJSON(_ ids: [String: [String]]) -> JSONValue {
        var out: [String: JSONValue] = [:]
        for (group, list) in ids where !list.isEmpty { out[group] = .array(list.map { .string($0) }) }
        return .object(out)
    }

    /// Lenient: anything that is not an object of lists of text is read as no ids.
    static func fromJSON(_ value: JSONValue?) -> [String: [String]] {
        guard case .object(let o)? = value else { return [:] }
        var out: [String: [String]] = [:]
        for (group, list) in o {
            guard case .array(let items) = list else { continue }
            out[group] = items.map { $0.stringValue ?? "" }
        }
        return out
    }

    /// `existing` made to fit a list of `size` entries: an id that is text and not repeated stays where it is, and a
    /// missing, empty or repeated one is replaced by a new id. Never reorders.
    static func fit(_ existing: [String]?, size: Int) -> [String] {
        var seen = Set<String>()
        var out: [String] = []
        for i in 0..<max(0, size) {
            if let id = existing?[safe: i], !id.isEmpty, seen.insert(id).inserted {
                out.append(id)
            } else {
                var fresh = newId()
                while !seen.insert(fresh).inserted { fresh = newId() }
                out.append(fresh)
            }
        }
        return out
    }

    /// `ids` after entry `index` of the group at `groupPath` was removed: its id goes, and groups inside later entries shift down.
    static func afterRemove(_ ids: [String: [String]], groupPath: String, index: Int) -> [String: [String]] {
        var out: [String: [String]] = [:]
        let inner = "\(groupPath)["
        for (key, list) in ids {
            if key == groupPath {
                out[key] = list.enumerated().filter { $0.offset != index }.map(\.element)
            } else if key.hasPrefix(inner) {
                let rest = key.dropFirst(inner.count)
                guard let close = rest.firstIndex(of: "]"), let at = Int(rest[rest.startIndex..<close]) else { out[key] = list; continue }
                if at == index { continue }
                if at > index { out["\(inner)\(at - 1)\(rest[close...])"] = list } else { out[key] = list }
            } else {
                out[key] = list
            }
        }
        return out
    }

    /// The id of entry `index` of the group at `groupPath`, or nil.
    static func idAt(_ ids: [String: [String]], _ groupPath: String, _ index: Int) -> String? {
        guard let id = ids[groupPath]?[safe: index], !id.isEmpty else { return nil }
        return id
    }
}

private extension Array {
    subscript(safe i: Int) -> Element? { indices.contains(i) ? self[i] : nil }
}
