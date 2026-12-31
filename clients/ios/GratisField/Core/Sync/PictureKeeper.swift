// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Keeps the pictures a downloaded collection's forms show, so they show with no connection. A download calls `keep` once
/// the forms are stored and a removal calls `forget`. Neither may fail the caller: a picture that did not arrive is simply
/// fetched the first time a form shows it. Android `PictureKeeper`.
protocol PictureKeeper: Sendable {
    /// Records that `collectionId` needs `addresses` (replacing what it listed before) and fetches the ones not here yet.
    func keep(collectionId: String, addresses: [String]) async
    /// The collection is gone: its pictures go too, except the ones another downloaded collection still lists.
    /// `accountKey` is the account the removal is for (see `PictureAccount`), which is not always the one signed in now.
    func forget(collectionId: String, accountKey: String) async
}

/// The one spelling of an account's key, so the cache and the callers of `PictureKeeper.forget` agree.
enum PictureAccount {
    static func key(userId: String, portal: String) -> String { "\(userId)|\(portal)" }
}

/// The picture addresses a form's questions name: an image display's or hotspot's picture and each image choice's picture.
enum PictureRefs {
    static func fromQuestions(_ questions: JSONValue?) -> [String] {
        var out: [String] = []
        func add(_ v: JSONValue?) {
            if let s = v?.stringValue, !s.trimmingCharacters(in: .whitespaces).isEmpty, !out.contains(s) { out.append(s) }
        }
        func walk(_ el: JSONValue?) {
            for q in el?.arrayValue ?? [] {
                switch q["type"]?.stringValue {
                case "image-display", "image-hotspot": add(q["imageUrl"])
                case "sketch": add(q["backgroundImageUrl"])
                case "image-choice": for c in q["choices"]?.arrayValue ?? [] { add(c["imageUrl"]) }
                default: break
                }
                walk(q["children"])
            }
        }
        walk(questions)
        return out
    }
}
