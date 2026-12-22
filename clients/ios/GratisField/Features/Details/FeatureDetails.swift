// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One label and value on the details sheet.
struct DetailField: Equatable, Identifiable {
    let label: String
    let value: String
    /// Files to open from this row (a voice note, a PDF, a signature).
    var files: [ReadoutFile] = []
    var id: String { label }
}

/// One row of a related table under a feature.
struct RelatedCardRow: Equatable, Identifiable {
    let globalId: String
    let title: String
    let subtitle: String?
    /// Waiting in the outbox.
    let pending: Bool
    var id: String { globalId }
}

/// One related table under a feature: its records, newest first, and whether one may be added.
struct RelatedCard: Equatable, Identifiable {
    let link: RelatedLink
    let rows: [RelatedCardRow]
    let canAdd: Bool
    /// The portal could not be read for a collection that is not downloaded: only unsent records show.
    var unavailable = false
    /// How many the portal counted, for a collection drawn live (this phone's unsent ones are added); nil when the
    /// records were read from the phone.
    var portalCount: Int?
    /// The portal stopped counting: there are at least this many.
    var capped = false
    var id: String { link.childLayerKey }
    var count: Int { portalCount.map { $0 + rows.filter(\.pending).count } ?? rows.count }
    var countText: String { capped ? "\(count)+" : String(count) }
}

/// What the delete confirmation says about a feature's related records (Android `DeleteWarning`).
enum DeleteWarning: Equatable {
    case plain
    /// These tables lose records with it; `unknown` when this phone cannot count some of them.
    case related(tables: [(label: String, count: Int)], unknown: Bool)
    /// A related table refuses the delete while it has records: they have to go first.
    case blocked(label: String, count: Int)

    static func == (a: DeleteWarning, b: DeleteWarning) -> Bool {
        switch (a, b) {
        case (.plain, .plain): return true
        case (.blocked(let l1, let c1), .blocked(let l2, let c2)): return l1 == l2 && c1 == c2
        case (.related(let t1, let u1), .related(let t2, let u2)):
            return u1 == u2 && t1.count == t2.count && zip(t1, t2).allSatisfy { $0.label == $1.label && $0.count == $1.count }
        default: return false
        }
    }

    /// `cascades` are the related tables whose rule on parent delete is not "keep"; `cards` are the ones this phone could
    /// count (none when the copy is live or not downloaded, so a table with no card is unknown, never "0").
    static func of(cascades: [RelatedLink], cards: [RelatedCard]) -> DeleteWarning {
        if cascades.isEmpty { return .plain }
        let counted = cascades.map { link in (link: link, card: cards.first { $0.link.dataLayerId == link.dataLayerId && $0.link.childLayerKey == link.childLayerKey }) }
        if let hit = counted.first(where: { $0.link.onParentDelete == "block" && ($0.card?.count ?? 0) > 0 }) {
            return .blocked(label: hit.link.label, count: hit.card?.count ?? 0)
        }
        let tables = counted.compactMap { item -> (label: String, count: Int)? in
            guard let card = item.card, card.count > 0 else { return nil }
            return (item.link.label, card.count)
        }
        let unknown = counted.contains { $0.card == nil }
        return tables.isEmpty && !unknown ? .plain : .related(tables: tables, unknown: unknown)
    }
}

/// Carries the photo service along with the details; the closures inside cannot be compared, and two details for the
/// same feature are the same however the service was made.
struct PhotoServiceBox: Equatable {
    let service: PhotoService
    static func == (a: PhotoServiceBox, b: PhotoServiceBox) -> Bool { true }
}

/// What the details sheet shows for one feature. Built from the stored record only, so it works offline and for a
/// record still in the outbox. Mirrors the read side of Android's `FeatureDetailsViewModel`.
struct FeatureDetails: Equatable {
    var globalId: String
    var title: String
    /// The layer's name.
    var subtitle: String
    /// "34.005800, -117.679100" for a point, nil for a line, polygon or table row.
    var coordinates: String?
    var fields: [DetailField]
    /// Waiting in the outbox, not on the portal yet.
    var queued: Bool
    /// Why a queued record has not gone yet, from its last attempt; nil before it has been tried.
    var queuedFailure: String?
    /// The portal refused the record: it can only be discarded.
    var refused = false
    /// "Last edited ..." line parts: the time the record was last edited (else created) and, when it is a name and not
    /// an id, who did it. Read from `_edited_at` / `_created_at`, as Android does; nil for a record not yet sent.
    var lastEditedAt: String?
    var lastEditedBy: String?
    /// This account may delete it: the layer takes edits and, when it limits edits to a person's own rows, it is theirs.
    var canDelete = false
    /// This account may change its answers.
    var canEdit = false
    /// This account may edit it and its shape is one the move screen can handle (not a multi-part shape or a table row).
    var canMove = false
    /// `dataLayerId/layerKey` of the layer it is on, for the actions on the sheet.
    var layerId: String?
    /// Its shape, for the navigate overlay; nil for a table row.
    var geometry: JSONValue?
    /// The related tables under it, in layer order; empty when it has none.
    var related: [RelatedCard] = []
    /// The related tables that lose records (or refuse the delete) when this feature goes.
    var deleteCascades: [RelatedLink] = []
    /// What the delete confirmation says about its related records.
    var deleteWarning: DeleteWarning { DeleteWarning.of(cascades: deleteCascades, cards: related) }
    /// What finding its pictures needs; nil for a draft, which has none on the portal.
    var photoContext: PhotoContext?
    var photoService: PhotoServiceBox?
    /// The own-edit window: closed says why Edit is missing, open says how long is left (Android `window`).
    var window: EditWindow = .unlimited
    /// A form still being filled in, not yet a record: the sheet offers Edit (carry on) and Discard.
    var isDraft = false

    /// There is a place to walk to.
    var canNavigate: Bool { Navigation.target(geometry, from: LatLon(lat: 0, lon: 0)) != nil }

    /// Property names that are plumbing, not answers (used only when no form can read the record).
    static let hiddenKeys: Set<String> = ["gps_accuracy_m", "gps_below_requirement", "global_id", "globalid", "objectid", "id"]

    private static let nameKeys: Set<String> = ["name", "title", "label", "site_name", "sitename"]

    /// A short name for a feature from its own values (Android `RelatedRows.title`): a field called name, title, label,
    /// site_name or sitename, else the first text value. System keys (leading underscore), non-text values and GUIDs
    /// never name it; more than 60 characters are cut to 57 and "...".
    static func title(properties: [String: JSONValue], order: [String]) -> String? {
        func usable(_ v: JSONValue?) -> String? {
            guard case .string(let raw)? = v else { return nil }
            let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            // A date or time is an answer, not a name: it would read as a raw timestamp.
            if s.isEmpty || isGuid(s) || RelatedRows.isDateShaped(s) { return nil }
            return s.count > 60 ? String(s.prefix(57)) + "..." : s
        }
        for key in order where nameKeys.contains(key.lowercased()) {
            if let t = usable(properties[key]) { return t }
        }
        for key in order where !key.hasPrefix("_") {
            if let t = usable(properties[key]) { return t }
        }
        return nil
    }

    /// The name a queued change is shown under in the Outbox, from the whole record in the layer's field order.
    static func label(properties: JSONValue?, fieldsJson: String) -> String? {
        guard let props = properties?.objectValue else { return nil }
        return title(properties: props, order: order(fieldsJson: fieldsJson, properties: props))
    }

    /// 32 to 36 hex digits and dashes, Android's `UUID` rule for a key that is the same on every row.
    static func isGuid(_ s: String) -> Bool {
        (32...36).contains(s.count) && s.allSatisfy { $0.isHexDigit || $0 == "-" }
    }

    static func text(_ v: JSONValue?) -> String? {
        switch v {
        case .string(let s)?: return s
        case .number(let n)?: return n == n.rounded() && abs(n) < 1e15 ? String(Int64(n)) : String(n)
        case .bool(let b)?: return b ? "Yes" : "No"
        default: return nil
        }
    }

    /// Field order: the layer's `FeatureField[]` order, then any other property by name.
    static func order(fieldsJson: String, properties: [String: JSONValue]) -> [String] {
        var order = (JSONValue.parse(fieldsJson)?.arrayValue ?? []).compactMap { $0["name"]?.stringValue }
        for key in properties.keys.sorted() where !order.contains(key) { order.append(key) }
        return order
    }

    /// Labelled values straight from the stored properties, for a record whose form cannot be read (a form not on the
    /// device, too new for this build). The layer's labels and order; empty and plumbing values left out.
    static func plainFields(fieldsJson: String, properties: [String: JSONValue]) -> [DetailField] {
        var labels: [String: String] = [:]
        for f in JSONValue.parse(fieldsJson)?.arrayValue ?? [] {
            guard let name = f["name"]?.stringValue else { continue }
            let label = f["label"]?.stringValue ?? ""
            labels[name] = label.trimmingCharacters(in: .whitespaces).isEmpty ? name : label
        }
        return order(fieldsJson: fieldsJson, properties: properties)
            .filter { !hiddenKeys.contains($0.lowercased()) && !$0.hasPrefix("_") }
            .compactMap { key in
                guard let value = text(properties[key]), !value.isEmpty else { return nil }
                return DetailField(label: labels[key] ?? key, value: value)
            }
    }

    static func build(globalId: String, layerLabel: String, fieldsJson: String, fields: [DetailField], properties: JSONValue?,
                      geometry: JSONValue?, queued: Bool) -> FeatureDetails {
        let props = properties?.objectValue ?? [:]
        func str(_ key: String) -> String? {
            guard case .string(let s)? = props[key] else { return nil }
            let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
            return t.isEmpty ? nil : t
        }
        let by = (str("_edited_by") ?? str("_created_by")).flatMap { isGuid($0) ? nil : $0 }
        var built = FeatureDetails(globalId: globalId, title: title(properties: props, order: order(fieldsJson: fieldsJson, properties: props)) ?? layerLabel,
                                   subtitle: layerLabel, coordinates: pointText(geometry), fields: fields, queued: queued,
                                   lastEditedAt: str("_edited_at") ?? str("_created_at"), lastEditedBy: by)
        built.geometry = geometry
        return built
    }

    static func pointText(_ geometry: JSONValue?) -> String? {
        guard geometry?["type"]?.stringValue == "Point", let c = geometry?["coordinates"]?.arrayValue, c.count >= 2,
              let lon = c[0].doubleValue, let lat = c[1].doubleValue else { return nil }
        return String(format: "%.6f, %.6f", lat, lon)
    }
}
