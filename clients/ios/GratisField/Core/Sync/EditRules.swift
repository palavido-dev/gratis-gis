// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Who may change a feature on the phone. The server decides in the end; this only decides what to offer.
enum EditRules {
    /// The layer takes edits, and when it limits them to a person's own rows the feature is theirs: made on this phone
    /// and not sent yet, or created by them.
    static func mayEdit(layer: LayerRecord, properties: JSONValue?, queued: Bool, userId: String) -> Bool {
        guard layer.addable else { return false }
        guard layer.editingPolicy == "own-rows-only" else { return true }
        if queued { return true }
        return properties?["_created_by"]?.stringValue == userId
    }
}
