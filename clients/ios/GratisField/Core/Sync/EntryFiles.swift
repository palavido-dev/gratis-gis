// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Files taken for the entries of a repeating group. While a record is on the phone each entry carries an id (`_eid`)
/// and its files are stored under a key that names the entry by it: `visits[~3f9a].photo`. Only when the record is
/// sent do the uploaded descriptors go into the entry that id names, in the same place the web puts them, and every
/// `_eid` is removed before anything leaves the phone. Mirrors Android's `EntryFiles`.
enum EntryFiles {
    static let key = "_eid"

    static func isEntryKey(_ key: String) -> Bool { key.contains("[~") }

    /// Every entry id found in `root`, at any depth.
    static func all(_ root: JSONValue) -> Set<String> { EntryIds.all(root) }

    /// The entry ids a file key names (`visits[~3f9a].photo` gives `3f9a`).
    static func idsInKey(_ key: String) -> [String] {
        var out: [String] = []
        var rest = Substring(key)
        while let open = rest.range(of: "[~"), let close = rest[open.upperBound...].firstIndex(of: "]") {
            out.append(String(rest[open.upperBound..<close]))
            rest = rest[rest.index(after: close)...]
        }
        return out
    }

    /// `props` with each answer put at its key. A plain question key replaces that property, as before; an entry key puts
    /// the descriptors into the entry its id names. A key whose entry is no longer there (it was removed after the file
    /// was taken) is left out, and so are its files' descriptors.
    static func place(_ props: JSONObject, _ answers: JSONObject) -> JSONObject {
        var out = props
        for (k, value) in answers {
            if isEntryKey(k) { out = setByKey(out, k.split(separator: ".", omittingEmptySubsequences: false).map(String.init), value) } else { out[k] = value }
        }
        return out
    }

    private static func step(_ text: String) -> (id: String, eid: String?)? {
        guard let open = text.firstIndex(of: "[") else { return text.isEmpty ? nil : (text, nil) }
        guard text.hasSuffix("]"), text[text.index(after: open)...].hasPrefix("~") else { return nil }
        let id = String(text[text.startIndex..<open])
        let eid = String(text[text.index(open, offsetBy: 2)..<text.index(before: text.endIndex)])
        return id.isEmpty || eid.isEmpty ? nil : (id, eid)
    }

    private static func setByKey(_ node: JSONObject, _ parts: [String], _ value: JSONValue) -> JSONObject {
        guard let first = parts.first, let s = step(first) else { return node }
        var out = node
        guard let eid = s.eid else {
            // The files an entry already holds (a record being edited) come first and stay as they are.
            if parts.count == 1 { out[s.id] = QueueDrain.mergeDescriptors(existing: node[s.id], added: value) }
            return out
        }
        guard parts.count > 1, case .array(var list)? = node[s.id],
              let at = list.firstIndex(where: { if case .object(let e) = $0, case .string(let id)? = e[key] { return id == eid } else { return false } }),
              case .object(let entry) = list[at] else { return node }
        list[at] = .object(setByKey(entry, Array(parts.dropFirst()), value))
        out[s.id] = .array(list)
        return out
    }

    /// `root` with every `_eid` taken out, at any depth.
    static func strip(_ root: JSONObject) -> JSONObject { EntryIds.strip(root) }
}
