// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Choosing the parent of a placed record when its location does not decide it. A `link` layer rule fills the parent
/// key when the point is inside exactly one parent; on zero or several matches it returns a `needsChoice` entry
/// instead. Port of Android's `ParentChoices`; keep the two in step. Design: plan/place-to-link-design.md.
enum ParentChoiceReason: Equatable {
    case none, several, moved
}

struct ParentCandidate: Equatable {
    /// The parent's key as the rule returned it (a string or a number), written back unchanged.
    var key: JSONValue
    var label: String
    /// Other fields the rule copies from the parent, such as its name.
    var copy: [String: JSONValue]
    var distanceM: Double?
}

struct ParentChoice: Equatable {
    var ruleId: String
    var reason: ParentChoiceReason
    /// The child field that holds the parent key.
    var field: String
    var candidates: [ParentCandidate]
}

enum ParentChoices {
    /// Reads a rules result's `needsChoice`. Malformed entries are dropped so a newer server cannot break the form.
    static func read(_ raw: JSONValue?) -> [ParentChoice] {
        guard case .array(let items)? = raw else { return [] }
        return items.compactMap { item -> ParentChoice? in
            guard case .object(let o) = item,
                  case .string(let ruleId)? = o["ruleId"],
                  case .string(let field)? = o["field"], !field.isEmpty else { return nil }
            var reason = ParentChoiceReason.none
            if case .string(let r)? = o["reason"] { reason = r == "several" ? .several : (r == "moved" ? .moved : .none) }
            var seen = Set<String>()
            var list: [ParentCandidate] = []
            if case .array(let cands)? = o["candidates"] {
                for c in cands {
                    guard case .object(let co) = c, let key = co["key"] else { continue }
                    let id: String
                    switch key {
                    case .string(let s) where !s.isEmpty: id = s
                    case .number(let n) where n.isFinite: id = String(n)
                    default: continue
                    }
                    if !seen.insert(id).inserted { continue }
                    var label = ""
                    if case .string(let l)? = co["label"] { label = l.trimmingCharacters(in: .whitespacesAndNewlines) }
                    var copy: [String: JSONValue] = [:]
                    if case .object(let cp)? = co["copy"] { copy = cp }
                    var distance: Double?
                    if case .number(let d)? = co["distanceM"], d.isFinite, d >= 0 { distance = d }
                    list.append(ParentCandidate(key: key, label: label.isEmpty ? id : label, copy: copy, distanceM: distance))
                }
            }
            // The engine lists candidates nearest first; re-sort only when every one has a distance.
            if !list.isEmpty, list.allSatisfy({ $0.distanceM != nil }) {
                list.sort { ($0.distanceM!, $0.label) < ($1.distanceM!, $1.label) }
            }
            return ParentChoice(ruleId: ruleId, reason: reason, field: field, candidates: list)
        }
    }

    /// The properties with the chosen parent's key and its copied fields set. Never mutates.
    static func apply(_ properties: [String: JSONValue], _ choice: ParentChoice, _ picked: ParentCandidate) -> [String: JSONValue] {
        var out = properties
        for (k, v) in picked.copy { out[k] = v }
        out[choice.field] = picked.key
        return out
    }

    /// True when the key is still blank, so the form must ask before saving.
    static func stillMissing(_ properties: [String: JSONValue], _ choice: ParentChoice) -> Bool {
        switch properties[choice.field] {
        case nil, .null?: return true
        case .string(let s)?: return s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        default: return false
        }
    }

    /// "120 m" under a kilometre, else "1.4 km".
    static func distanceText(_ m: Double) -> String {
        m < 1000 ? "\(Int(m.rounded())) m" : String(format: "%.1f km", m / 1000)
    }
}
