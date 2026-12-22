// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Who may change a feature on the phone. The server decides in the end; this only decides what to offer, so a person
/// is not led into an action that is refused when it syncs.
enum EditRules {
    /// The layer takes edits and the own-edit window (an opt-in per collection, Android `OwnEditWindow`) is not closed.
    /// A feature still on this phone is always its person's own, so only the layer's setting decides.
    /// `access` is what the portal said this account may do through the collection (nil when it did not say): it decides
    /// Edit, and on whose records, instead of the layer's Add setting.
    static func mayEdit(layer: LayerRecord, properties: JSONValue?, queued: Bool, userId: String,
                        collectionData: JSONValue? = nil, now: Date = Date(), access: LayerFieldAccess? = nil) -> Bool {
        // A record still on this phone was added by this person, so adding is what lets them keep editing it; an
        // add-only collection share must not lock them out of their own unsent record.
        if queued { return access?.canAdd ?? layer.addable }
        guard access?.canEdit ?? layer.addable else { return false }
        return window(layer: layer, properties: properties, userId: userId, collectionData: collectionData, now: now, access: access) != .closed
    }

    /// What the collection's own-edit window says about this record (Android `FeatureDetailsViewModel`): the portal's answer
    /// for this account rules when it gave one, the layer's own setting is only the fallback.
    static func window(layer: LayerRecord, properties: JSONValue?, userId: String, collectionData: JSONValue? = nil,
                       now: Date = Date(), access: LayerFieldAccess? = nil) -> EditWindow {
        OwnEditWindow.of(properties: properties?.objectValue ?? [:], window: OwnEditWindow.windowOf(collectionData),
                         layerLimitsToOwnRows: access?.ownRowsOnly ?? (layer.editingPolicy == "own-rows-only"),
                         now: now, userId: userId)
    }

    /// "3 days left to edit", in the largest whole unit (Android `windowLeftText`).
    static func windowLeftText(_ millis: Int64) -> String {
        let days = millis / 86_400_000, hours = millis / 3_600_000, minutes = max(1, millis / 60_000)
        let (key, n) = days >= 1 ? ("details_window_days", days) : hours >= 1 ? ("details_window_hours", hours) : ("details_window_minutes", minutes)
        return String.localizedStringWithFormat(NSLocalizedString(key, comment: ""), Int(n))
    }

    /// Delete is offered when the person may edit and the layer is not the parent end of a relationship that would
    /// delete or block on records the phone cannot show yet. `links` is nil for a collection downloaded before the
    /// links were kept: nothing is known, so nothing is offered until it is refreshed.
    static func mayDelete(layer: LayerRecord, properties: JSONValue?, queued: Bool, userId: String,
                          collectionData: JSONValue?, links: [RelatedLink]?, now: Date = Date(), access: LayerFieldAccess? = nil) -> Bool {
        guard mayEdit(layer: layer, properties: properties, queued: queued, userId: userId, collectionData: collectionData, now: now, access: access),
              queued || (access?.canDelete ?? true), let links else { return false }
        return RelatedLinks.cascadesFrom(links, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey).isEmpty
    }
}
