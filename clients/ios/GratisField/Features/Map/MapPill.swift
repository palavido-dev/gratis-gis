// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The pill under the header that says whether the map shows the portal's live data or the copy on the phone, and what
/// a tap does. Pure, so the rules are tested without a screen. Android's pill logic in `MapScreen.kt`.
struct MapPill: Equatable {
    enum Tap: Equatable {
        /// A live collection that is not on the phone: its page, where the download lives.
        case openCollection
        /// A downloaded collection shown live: back to the copy.
        case showCopy
        /// A downloaded collection shown from the copy: to the live view.
        case showLive
        /// Offline: nothing to switch to.
        case none
    }

    var label: String
    var hint: String
    var tone: FieldTone
    var live: Bool
    var tap: Tap

    /// Nil when the collection is neither live nor on the phone (nothing to say).
    /// - Parameters:
    ///   - live: the map is drawn from the portal.
    ///   - downloaded: a copy of the collection is on the phone.
    ///   - lostConnection: the connection was lost on this visit and the map moved to the copy by itself.
    static func of(online: Bool, live: Bool, downloaded: Bool, lostConnection: Bool) -> MapPill? {
        guard live || downloaded else { return nil }
        let onCopyOffline = !online && downloaded && !live
        let backOnline = online && !live && lostConnection
        let label: String
        if live { label = "map_pill_live" } else if backOnline { label = "map_pill_back_online" } else { label = "map_pill_copy" }
        let hint: String
        if onCopyOffline { hint = "map_pill_copy_lost" }
        else if backOnline { hint = "map_pill_back_online_hint" }
        else if live && downloaded { hint = "map_pill_live_to_copy" }
        else if live { hint = "map_pill_live_to_download" }
        else { hint = "map_pill_copy_to_live" }
        let tone: FieldTone
        if live || backOnline { tone = .info } else if onCopyOffline { tone = .warn } else { tone = .success }
        let tap: Tap
        if onCopyOffline { tap = .none } else if live && downloaded { tap = .showCopy } else if live { tap = .openCollection } else { tap = .showLive }
        return MapPill(label: label, hint: hint, tone: tone, live: live, tap: tap)
    }
}
