// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Where an answer lives in a response. A top-level question is its id; an answer inside a repeating group is
/// `group[2].child`, the path the engine's `form.state` and `form.validate` use. This only walks and rebuilds
/// JSON: it never decides what an answer means.
enum ResponsePath {
    /// One step: a question id and, for a repeating group's entry, its index.
    struct Step: Equatable {
        var id: String
        var index: Int?
    }

    /// `a[1].b` to [a at 1, b]. Nil when the text is not a path.
    static func parse(_ path: String) -> [Step]? {
        if path.isEmpty { return nil }
        var steps: [Step] = []
        for part in path.split(separator: ".", omittingEmptySubsequences: false) {
            guard let step = parseStep(String(part)) else { return nil }
            steps.append(step)
        }
        // Only the last step may be a bare id; every step before it names an entry.
        if steps.dropLast().contains(where: { $0.index == nil }) { return nil }
        if steps.last?.index != nil { return nil }
        return steps
    }

    private static func parseStep(_ part: String) -> Step? {
        if part.isEmpty || part.contains("]") && !part.hasSuffix("]") { return nil }
        guard let open = part.firstIndex(of: "[") else {
            return part.contains("]") ? nil : Step(id: part, index: nil)
        }
        let id = String(part[part.startIndex..<open])
        let rest = part[part.index(after: open)...]
        guard !id.isEmpty, !id.contains("]"), rest.hasSuffix("]") else { return nil }
        let digits = String(rest.dropLast())
        guard !digits.isEmpty, digits.allSatisfy({ $0.isASCII && $0.isNumber }), let index = Int(digits) else { return nil }
        return Step(id: id, index: index)
    }

    static func path(prefix: String, id: String) -> String { prefix + id }

    /// The path of entry `index` of the group at `groupPath`, as a prefix for its children.
    static func entryPrefix(groupPath: String, index: Int) -> String { "\(groupPath)[\(index)]." }

    /// The answer at `path`, or nil when there is none.
    static func get(_ root: JSONObject, _ path: String) -> JSONValue? {
        guard let steps = parse(path) else { return nil }
        var node = root
        for (i, step) in steps.enumerated() {
            let child = node[step.id]
            if i == steps.count - 1 { return child }
            guard let index = step.index, case .array(let list)? = child, list.indices.contains(index),
                  case .object(let entry) = list[index] else { return nil }
            node = entry
        }
        return nil
    }

    /// `root` with the answer at `path` set; nil removes it. A path that leads nowhere changes nothing.
    static func set(_ root: JSONObject, _ path: String, _ value: JSONValue?) -> JSONObject {
        guard let steps = parse(path) else { return root }
        return setAt(root, steps, 0, value)
    }

    private static func setAt(_ node: JSONObject, _ steps: [Step], _ at: Int, _ value: JSONValue?) -> JSONObject {
        let step = steps[at]
        var out = node
        if at == steps.count - 1 {
            if let value { out[step.id] = value } else { out.removeValue(forKey: step.id) }
            return out
        }
        guard let index = step.index, case .array(var list)? = node[step.id], list.indices.contains(index),
              case .object(let entry) = list[index] else { return node }
        list[index] = .object(setAt(entry, steps, at + 1, value))
        out[step.id] = .array(list)
        return out
    }

    /// The number of entries in the repeating group at `groupPath`.
    static func entryCount(_ root: JSONObject, _ groupPath: String) -> Int {
        if case .array(let list)? = get(root, groupPath) { return list.count }
        return 0
    }

    /// `root` with one empty entry added to the group at `groupPath`.
    static func addEntry(_ root: JSONObject, _ groupPath: String) -> JSONObject {
        var list: [JSONValue] = []
        if case .array(let current)? = get(root, groupPath) { list = current }
        list.append(.object([:]))
        return set(root, groupPath, .array(list))
    }

    /// `root` with entry `index` of the group at `groupPath` removed. Later entries shift down.
    static func removeEntry(_ root: JSONObject, _ groupPath: String, _ index: Int) -> JSONObject {
        guard case .array(var list)? = get(root, groupPath), list.indices.contains(index) else { return root }
        list.remove(at: index)
        return set(root, groupPath, .array(list))
    }
}
