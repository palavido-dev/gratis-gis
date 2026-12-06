// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Puts a pick list's entries into the questions that name it, as the web field runtime does before it draws a
/// form (`resolvePickListChoices`): a designer leaves `choices` empty and writes `pickListId`, and the runtime
/// fills the choices in. The engine validates a choice against `choices`, so the schema it sees must carry them
/// too. Choices the author wrote by hand win over the list, as on the web.
enum PickListResolver {
    /// Every pick list a form refers to by id and has no inline choices for.
    static func referencedIds(_ schema: JSONObject) -> [String] {
        var out: [String] = []
        walk(schema["questions"]) { q in
            if let id = q["pickListId"]?.stringValue, !hasChoices(q), !out.contains(id) { out.append(id) }
        }
        return out
    }

    /// The schema with each referenced list's entries as that question's choices.
    static func resolve(_ schema: JSONObject, lists: [String: [FormChoice]]) -> JSONObject {
        guard !lists.isEmpty, case .array(let questions)? = schema["questions"] else { return schema }
        var out = schema
        out["questions"] = .array(questions.map { fill($0, lists) })
        return out
    }

    /// The entries of a cached `PickListData` as choices.
    static func choicesOf(_ data: JSONObject) -> [FormChoice] {
        guard case .array(let entries)? = data["entries"] else { return [] }
        var out: [FormChoice] = []
        for e in entries {
            guard case .object(let o) = e, let code = o["code"]?.stringValue else { continue }
            out.append(FormChoice(value: code, label: o["label"]?.stringValue ?? code))
        }
        return out
    }

    private static func hasChoices(_ q: JSONObject) -> Bool {
        if case .array(let c)? = q["choices"] { return !c.isEmpty }
        return false
    }

    private static func fill(_ el: JSONValue, _ lists: [String: [FormChoice]]) -> JSONValue {
        guard case .object(var q) = el else { return el }
        if case .array(let children)? = q["children"] { q["children"] = .array(children.map { fill($0, lists) }) }
        if let id = q["pickListId"]?.stringValue, let list = lists[id], !hasChoices(q) {
            q["choices"] = .array(list.map { .object(["value": .string($0.value), "label": .string($0.label)]) })
        }
        return .object(q)
    }

    private static func walk(_ el: JSONValue?, _ visit: (JSONObject) -> Void) {
        guard case .array(let items)? = el else { return }
        for item in items {
            guard case .object(let q) = item else { continue }
            visit(q)
            walk(q["children"], visit)
        }
    }
}
