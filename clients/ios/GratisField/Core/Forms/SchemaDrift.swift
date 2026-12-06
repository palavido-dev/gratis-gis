// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The form change warning. A record started on one version of a layer's schema can be finished after a
/// download brought another. The server has no form version number, so the stand-in is the layer's
/// `schemaHash`, which a draft keeps from the moment it was started. The hash rides inside the draft's saved
/// response under a reserved key, so no database column is needed; `strip` takes it out before the engine
/// ever sees the response.
enum SchemaDrift {
    /// Reserved response key. It is never a question id, and the engine never sees it.
    static let key = "__capturedSchemaHash"

    /// The hash a saved response was captured against, or nil for a draft saved before this existed.
    static func capturedHash(_ saved: JSONObject) -> String? { saved[key]?.stringValue }

    /// The response without the reserved key.
    static func strip(_ saved: JSONObject) -> JSONObject {
        var out = saved
        out.removeValue(forKey: key)
        return out
    }

    /// The response with `hash` recorded, for saving.
    static func stamp(_ response: JSONObject, hash: String?) -> JSONObject {
        guard let hash else { return response }
        var out = response
        out[key] = .string(hash)
        return out
    }

    /// True when the record was captured against another schema than the layer has now. Unknown on either
    /// side is not drift: a draft with no recorded hash, or a layer with none, cannot be compared.
    static func drifted(captured: String?, current: String?) -> Bool {
        guard let captured, let current else { return false }
        return captured != current
    }
}
