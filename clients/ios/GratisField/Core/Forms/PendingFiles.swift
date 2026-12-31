// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// How an answer inside a repeating group's entry names a file that is still on the phone: `{"pendingFile": "<blob id>"}`,
/// in the place the person left it. A file belongs to the unsent writes whose answer names it, and to no other. At send
/// the file goes up once and the placeholder becomes its descriptor; when the write lands, the same swap is made in the
/// record's other unsent writes. Opening a draft, an edit or a record turns placeholders back into plain blob ids (what
/// the form screen holds), and saving turns them into placeholders again. Mirrors Android's `PendingFiles`.
enum PendingFiles {
    static let key = "pendingFile"

    static func placeholder(_ blobId: String) -> JSONValue { .object([key: .string(blobId)]) }

    /// The blob id a placeholder names, or nil when `el` is not one.
    static func idOf(_ el: JSONValue) -> String? {
        guard case .object(let o) = el, o.count == 1, case .string(let id)? = o[key], !id.isEmpty else { return nil }
        return id
    }

    /// Every blob id named by a placeholder in `root`, at any depth.
    static func all(_ root: JSONValue) -> Set<String> {
        if let id = idOf(root) { return [id] }
        switch root {
        case .object(let o): return o.values.reduce(into: Set<String>()) { $0.formUnion(all($1)) }
        case .array(let a): return a.reduce(into: Set<String>()) { $0.formUnion(all($1)) }
        default: return []
        }
    }

    static func hasAny(_ root: JSONValue) -> Bool { !all(root).isEmpty }

    /// `root` with each placeholder replaced by the plain blob id it names.
    static func toIds(_ root: JSONObject) -> JSONObject {
        mapObject(root) { .string($0) }
    }

    /// `root` with the placeholder for `blobId` replaced by `descriptor`.
    static func resolve(_ root: JSONObject, blobId: String, descriptor: JSONValue) -> JSONObject {
        mapObject(root) { $0 == blobId ? descriptor : placeholder($0) }
    }

    /// `root` with each placeholder whose file is in `resolved` replaced by its descriptor.
    static func resolveAll(_ root: JSONObject, _ resolved: [String: JSONValue]) -> JSONObject {
        mapObject(root) { resolved[$0] ?? placeholder($0) }
    }

    /// `root` with the placeholder for `blobId` taken out of its list.
    static func remove(_ root: JSONObject, blobId: String) -> JSONObject {
        filterObject(root) { $0 != blobId }
    }

    private static func mapObject(_ o: JSONObject, _ f: (String) -> JSONValue) -> JSONObject {
        o.mapValues { map($0, f) }
    }

    private static func map(_ v: JSONValue, _ f: (String) -> JSONValue) -> JSONValue {
        if let id = idOf(v) { return f(id) }
        switch v {
        case .object(let o): return .object(mapObject(o, f))
        case .array(let a): return .array(a.map { map($0, f) })
        default: return v
        }
    }

    private static func filterObject(_ o: JSONObject, _ keep: (String) -> Bool) -> JSONObject {
        o.mapValues { filter($0, keep) }
    }

    private static func filter(_ v: JSONValue, _ keep: (String) -> Bool) -> JSONValue {
        switch v {
        case .object(let o): return .object(filterObject(o, keep))
        case .array(let a): return .array(a.compactMap { el in
            if let id = idOf(el) { return keep(id) ? el : nil }
            return filter(el, keep)
        })
        default: return v
        }
    }
}

/// Answer paths of entries in a repeating group (`visits[1].photo`), for keeping what a screen holds per path in step
/// when an entry is taken out and the later ones move up. Mirrors Android's `EntryPaths`.
enum EntryPaths {
    /// Where the answer at `path` is after entry `removed` of the group at `groupPath` is taken out: the same path for
    /// an answer outside that group, one lower for a later entry's, and nil for the removed entry's.
    static func afterRemoval(_ path: String, groupPath: String, removed: Int) -> String? {
        let head = "\(groupPath)["
        guard path.hasPrefix(head) else { return path }
        let rest = path.dropFirst(head.count)
        guard let close = rest.firstIndex(of: "]"), let index = Int(rest[rest.startIndex..<close]) else { return path }
        if index == removed { return nil }
        if index > removed { return head + String(index - 1) + String(rest[close...]) }
        return path
    }
}
