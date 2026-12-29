// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The questions on a form that are showing but that the phone cannot answer (the "Fill this question on the web"
/// rows). The screen names them when the form opens, if one of them stops the form being sent, and after a submit, if
/// one was left blank. Hidden questions are not listed: the form is not asking them. Android `WebOnlyQuestions`.
enum WebOnlyQuestions {
    /// `blocksSubmit`: the engine refuses the form until it has an answer, so it cannot be sent from the phone.
    struct Entry: Equatable {
        var label: String
        var required: Bool
        var blocksSubmit: Bool
        /// A choice question whose pick list is not on the phone: answerable once the list is fetched.
        var listMissing = false
        /// The pick lists those questions wait for.
        var listIds: Set<String> = []
    }

    /// Types the engine never asks for, even when marked required (packages/form-schema UNCAPTURABLE_QUESTION_TYPES):
    /// the form goes through without them, so they are never a reason the form cannot be sent.
    private static let uncapturable: Set<String> = ["route"]

    /// The listed questions, in form order, each name once. Questions that already hold an answer are left out.
    static func of(_ model: FormModel, _ snapshot: FormSnapshot) -> [Entry] {
        var out: [Entry] = []
        walk(model.questions, prefix: "", scope: snapshot.response, snapshot: snapshot, into: &out)
        return out
    }

    /// A pick-a-feature question that is showing and required: where its features come from.
    struct PickNeed: Equatable {
        var label: String
        var itemId: String?
        var layerKey: String?
    }

    /// The required pick-a-feature questions showing now (the screen says up front when one has no layer to choose from).
    static func requiredPicks(_ model: FormModel, _ snapshot: FormSnapshot) -> [PickNeed] {
        var out: [PickNeed] = []
        func walkPicks(_ qs: [FormQuestion], prefix: String, scope: JSONObject) {
            for q in qs {
                if q.kind == .skipped || q.kind == .page { continue }
                let path = prefix + q.id
                let state = snapshot.states[path]
                if let state, !state.visible { continue }
                switch q.kind {
                case .group:
                    walkPicks(q.children, prefix: prefix, scope: scope)
                case .repeatGroup:
                    guard case .array(let entries)? = scope[q.id] else { continue }
                    for (i, entry) in entries.enumerated() {
                        if case .object(let obj) = entry { walkPicks(q.children, prefix: "\(path)[\(i)].", scope: obj) }
                    }
                case .pickFeature:
                    if state?.required == true && !answered(scope[q.id]) {
                        let label = q.label.isEmpty ? q.id : q.label
                        if !out.contains(where: { $0.label == label }) { out.append(PickNeed(label: label, itemId: q.sourceItemId, layerKey: q.sourceLayerKey)) }
                    }
                default:
                    break
                }
            }
        }
        walkPicks(model.questions, prefix: "", scope: snapshot.response)
        return out
    }

    /// What the person is told the form cannot be sent over: the names of the questions that block it.
    static func blocking(_ entries: [Entry]) -> [String] { entries.filter(\.blocksSubmit).map(\.label) }

    /// The names of the required questions that wait only for a pick list the phone does not hold.
    static func waitingForList(_ entries: [Entry]) -> [String] { entries.filter { $0.blocksSubmit && $0.listMissing }.map(\.label) }

    /// The pick lists the required questions in `waitingForList` are waiting for.
    static func listsWaitedFor(_ entries: [Entry]) -> Set<String> {
        entries.filter { $0.blocksSubmit && $0.listMissing }.reduce(into: Set<String>()) { $0.formUnion($1.listIds) }
    }

    /// The names of the questions a saved record has no answer for, because the phone could not ask them.
    static func leftBlank(_ entries: [Entry]) -> [String] { entries.filter { !$0.blocksSubmit }.map(\.label) }

    private static func walk(_ qs: [FormQuestion], prefix: String, scope: JSONObject, snapshot: FormSnapshot, into out: inout [Entry]) {
        for q in qs {
            if q.kind == .skipped || q.kind == .page { continue }
            let path = prefix + q.id
            let state = snapshot.states[path]
            if let state, !state.visible { continue }
            switch q.kind {
            case .group:
                walk(q.children, prefix: prefix, scope: scope, snapshot: snapshot, into: &out)
            case .repeatGroup:
                guard case .array(let entries)? = scope[q.id] else { continue }
                for (i, entry) in entries.enumerated() {
                    guard case .object(let obj) = entry else { continue }
                    walk(q.children, prefix: "\(path)[\(i)].", scope: obj, snapshot: snapshot, into: &out)
                }
            case .unsupported:
                if answered(scope[q.id]) { continue }
                let required = state?.required == true
                let label = q.label.isEmpty ? q.id : q.label
                let blocks = required && !uncapturable.contains(q.type)
                let listGone = q.pickListId != nil && ["select-one", "select-many", "ranking"].contains(q.type)
                if let at = out.firstIndex(where: { $0.label == label }) {
                    out[at].required = out[at].required || required
                    out[at].blocksSubmit = out[at].blocksSubmit || blocks
                    out[at].listMissing = out[at].listMissing || listGone
                    if listGone, let id = q.pickListId { out[at].listIds.insert(id) }
                } else {
                    out.append(Entry(label: label, required: required, blocksSubmit: blocks, listMissing: listGone,
                                   listIds: listGone ? Set([q.pickListId].compactMap { $0 }) : []))
                }
            default:
                break
            }
        }
    }

    private static func answered(_ v: JSONValue?) -> Bool {
        switch v {
        case nil, .some(.null): return false
        case .some(.string(let s)): return !s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .some(.array(let a)): return !a.isEmpty
        case .some(.object(let o)): return !o.isEmpty
        case .some(.bool), .some(.number): return true
        }
    }
}
