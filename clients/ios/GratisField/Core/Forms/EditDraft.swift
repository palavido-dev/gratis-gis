// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// An edit that was not saved, kept on the phone so it can be offered again when the record's edit is reopened. One per
/// record and person, in the form table under its own key. It holds the record as the edit began (its answers and its
/// observation id), so a resumed edit is judged against that version: if the record changed meanwhile, the normal
/// conflict check says so.
struct EditDraft: Equatable {
    /// The answers as the person left them.
    var answers: JSONObject
    /// The record's answers as the edit began, the base for the diff.
    var original: JSONObject
    /// The record's `_observation_id` as the edit began.
    var base: String?

    static func key(scope: AccountScope, collectionId: String, dataLayerId: String, layerKey: String, globalId: String) -> String {
        "editdraft/\(scope.portal)/\(scope.userId)/\(collectionId)/\(dataLayerId)/\(layerKey)/\(globalId)"
    }

    var json: String {
        JSONValue.object([
            "answers": .object(answers),
            "original": .object(original),
            "base": base.map { JSONValue.string($0) } ?? JSONValue.null,
        ]).jsonString
    }

    static func decode(_ text: String?) -> EditDraft? {
        guard let text, let v = JSONValue.parse(text), let answers = v["answers"]?.objectValue, let original = v["original"]?.objectValue else { return nil }
        return EditDraft(answers: answers, original: original, base: v["base"]?.stringValue)
    }
}
