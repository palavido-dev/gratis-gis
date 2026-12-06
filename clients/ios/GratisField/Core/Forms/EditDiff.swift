// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What an edit changes, as the properties of the update to queue.
///
/// A cleared or newly hidden answer is not in the submitted properties at all (an empty answer removes its
/// key), so a diff of the submitted keys alone never sees it. Every form answer the record had that is now gone
/// goes in as an explicit null. The server merges the update over the row, so a null is what blanks the value
/// there. Mirrors Android's `EditDiff` (#1125).
enum EditDiff {
    /// `original` is the record as the form opened (without service columns), `submitted` what the form now
    /// holds. `isAnswer` says whether a key is a form question (columns the form does not show are never
    /// touched) and `isFiles` whether it holds files, which are saved a different way.
    static func changed(original: JSONObject, submitted: JSONObject, isAnswer: (String) -> Bool,
                        isFiles: (String) -> Bool = { _ in false }) -> JSONObject {
        var out: JSONObject = [:]
        for (k, v) in submitted {
            if k.hasPrefix("_") { continue }
            if original[k] != v { out[k] = v }
        }
        for (k, old) in original {
            if k.hasPrefix("_") || submitted[k] != nil { continue }
            if !isAnswer(k) || isFiles(k) { continue }
            if old == .null { continue }
            out[k] = .null
        }
        return out
    }

    /// Which keys may be nulled: form questions that were visible when the form opened. A value that was
    /// already hidden then (a stale answer to a question its condition had switched off) is not the person's
    /// to clear, and the submit prunes it, so it must not read as cleared.
    static func nullable(isQuestion: @escaping (String) -> Bool, statesAtOpen: [String: QuestionState]) -> (String) -> Bool {
        { key in isQuestion(key) && statesAtOpen[key]?.visible != false }
    }
}
