// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// An id for every entry of a repeating group while the record is on the phone, so a file taken for an entry stays
/// with that entry when an earlier entry is removed (a position would then name another entry). The id is the entry's
/// `_eid` value. A file's key names the entry by it (`visits[~3f9a].photo`), where an answer path names it by position
/// (`visits[1].photo`). The key becomes a position again only when the record is sent, and every `_eid` is removed
/// before anything leaves the phone. Mirrors Android's `EntryIds`.
enum EntryIds {
    static let key = "_eid"

    static func newId() -> String { String(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(12)) }

    private static func idOf(_ entry: JSONObject) -> String? {
        if case .string(let s)? = entry[key], !s.isEmpty { return s }
        return nil
    }

    /// One part of a key or path: the question id and, for an entry, its position or `~id`.
    private static func part(_ text: Substring) -> (id: String, at: String?)? {
        guard let open = text.firstIndex(of: "[") else {
            return text.isEmpty || text.contains("]") ? nil : (String(text), nil)
        }
        guard text.hasSuffix("]") else { return nil }
        let id = String(text[text.startIndex..<open])
        let at = String(text[text.index(after: open)..<text.index(before: text.endIndex)])
        return id.isEmpty || at.isEmpty ? nil : (id, at)
    }

    /// `response` with an id on every entry of every repeating group in `questions` that has none.
    static func assign(_ response: JSONObject, _ questions: [FormQuestion]) -> JSONObject {
        var out = response
        for q in questions {
            switch q.kind {
            case .repeatGroup:
                guard case .array(let list)? = out[q.id] else { continue }
                out[q.id] = .array(list.map { el in
                    guard case .object(var entry) = el else { return el }
                    if idOf(entry) == nil { entry[key] = .string(newId()) }
                    return .object(assign(entry, q.children))
                })
            // The children of a plain group are answered at the same level.
            case .group:
                out = assign(out, q.children)
            default:
                break
            }
        }
        return out
    }

    /// `a[1].b` to `a[~id].b` using the entries of `response`; nil when an entry on the way has no id.
    static func keyFor(_ response: JSONObject, _ path: String) -> String? {
        let parts = path.split(separator: ".", omittingEmptySubsequences: false)
        var node = response
        var out: [String] = []
        for (i, raw) in parts.enumerated() {
            guard let p = part(raw) else { return nil }
            guard let at = p.at else {
                if i != parts.count - 1 { return nil }
                out.append(p.id)
                continue
            }
            guard !at.hasPrefix("~"), let index = Int(at), case .array(let list)? = node[p.id], list.indices.contains(index),
                  case .object(let entry) = list[index], let eid = idOf(entry) else { return nil }
            out.append("\(p.id)[~\(eid)]")
            node = entry
        }
        return out.joined(separator: ".")
    }

    /// `a[~id].b` to `a[1].b` using the entries of `response`; nil when no entry carries the id.
    static func pathFor(_ response: JSONObject, _ key: String) -> String? {
        let parts = key.split(separator: ".", omittingEmptySubsequences: false)
        var node = response
        var out: [String] = []
        for (i, raw) in parts.enumerated() {
            guard let p = part(raw) else { return nil }
            guard let at = p.at else {
                if i != parts.count - 1 { return nil }
                out.append(p.id)
                continue
            }
            guard case .array(let list)? = node[p.id] else { return nil }
            let index: Int
            if at.hasPrefix("~") {
                let wanted = String(at.dropFirst())
                guard let found = list.firstIndex(where: { if case .object(let e) = $0 { return idOf(e) == wanted } else { return false } }) else { return nil }
                index = found
            } else {
                guard let n = Int(at) else { return nil }
                index = n
            }
            guard list.indices.contains(index), case .object(let entry) = list[index] else { return nil }
            out.append("\(p.id)[\(index)]")
            node = entry
        }
        return out.joined(separator: ".")
    }

    /// True when `key` names an entry by id (as opposed to a plain question id or a position).
    static func isEntryKey(_ key: String) -> Bool { key.contains("[~") }

    /// Every entry id found in `root`, at any depth.
    static func all(_ v: JSONValue) -> Set<String> {
        switch v {
        case .object(let o):
            var out = Set<String>()
            for (k, el) in o { if k == key, let id = el.stringValue { out.insert(id) } else { out.formUnion(all(el)) } }
            return out
        case .array(let a): return a.reduce(into: Set<String>()) { $0.formUnion(all($1)) }
        default: return []
        }
    }

    /// `root` with every `_eid` taken out, at any depth.
    static func strip(_ root: JSONObject) -> JSONObject {
        root.filter { $0.key != key }.mapValues(stripValue)
    }

    private static func stripValue(_ v: JSONValue) -> JSONValue {
        switch v {
        case .object(let o): return .object(strip(o))
        case .array(let a): return .array(a.map(stripValue))
        default: return v
        }
    }

    /// `to` with the `_eid` of each entry copied from the entry at the same position in `from`. For a result that was
    /// rebuilt without them (the engine's pruning keeps only what it knows).
    static func carry(from: JSONObject, to: JSONObject) -> JSONObject {
        to.reduce(into: JSONObject()) { out, pair in
            let (k, value) = pair
            switch (value, from[k]) {
            case (.array(let now), .array(let before)?):
                out[k] = .array(now.enumerated().map { i, el in
                    guard case .object(let entry) = el, before.indices.contains(i), case .object(let old) = before[i] else { return el }
                    var merged = carry(from: old, to: entry)
                    if merged[key] == nil, let eid = old[key] { merged[key] = eid }
                    return .object(merged)
                })
            case (.object(let now), .object(let before)?):
                out[k] = .object(carry(from: before, to: now))
            default:
                out[k] = value
            }
        }
    }
}
