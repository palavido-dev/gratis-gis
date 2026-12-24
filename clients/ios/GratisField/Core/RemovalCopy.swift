// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The words of the "Remove from device" question (Android `RemoveDialog`).
enum RemovalCopy {
    static func message(_ p: RemovalPreview, final: Bool, networkKept: Bool = false) -> String {
        if final { return String(format: String(localized: "collection_remove_final_body"), p.unsentEdits, p.drafts, p.photos) }
        var text = String(localized: "collection_remove_body")
        if p.bytes > 0 {
            text += "\n" + String(format: String(localized: "collection_remove_frees"), ByteCountFormatter.string(fromByteCount: p.bytes, countStyle: .file))
        }
        if networkKept { text += "\n" + String(localized: "collection_remove_network_kept") }
        if p.losesWork {
            text += "\n" + String(format: String(localized: "collection_remove_unsent"), p.unsentEdits, p.drafts, p.photos)
        }
        return text
    }
}
