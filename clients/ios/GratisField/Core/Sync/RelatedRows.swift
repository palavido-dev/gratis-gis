// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One related record under a feature, as the details sheet lists it.
struct RelatedRow: Equatable, Identifiable {
    var globalId: String
    var properties: [String: JSONValue]
    /// Waiting in this device's outbox.
    var pending = false
    var id: String { globalId }
}

/// How related records are ordered and labelled. The same rules as the web field app (`field-related.ts`), the
/// server's summary and Android's `RelatedRows`, so every app agrees on which record is the latest.
enum RelatedRows {
    /// Rows shown under a parent before "See all".
    static let preview = 3

    /// Records waiting on this device first (just captured), then newest by `sortField`, then by created time.
    static func order(_ rows: [RelatedRow], sortField: String?) -> [RelatedRow] {
        let sent = rows.filter { !$0.pending }.enumerated().sorted { a, b in
            let c = compare(a.element, b.element, sortField)
            return c != 0 ? c < 0 : a.offset < b.offset
        }.map(\.element)
        return rows.filter(\.pending) + sent
    }

    private static func compare(_ a: RelatedRow, _ b: RelatedRow, _ sortField: String?) -> Int {
        let bySort = sortField.map { compareNewest(a.properties[$0], b.properties[$0]) } ?? 0
        return bySort != 0 ? bySort : compareNewest(a.properties["_created_at"], b.properties["_created_at"])
    }

    /// Negative when `x` is newer. Blanks last; numbers as numbers, largest first; two date-shaped values as moments,
    /// latest first (two equal moments tie); anything else as text, last first.
    static func compareNewest(_ x: JSONValue?, _ y: JSONValue?) -> Int {
        func present(_ v: JSONValue?) -> JSONValue? {
            switch v {
            case .string(let s)? where !s.isEmpty: return v
            case .number?, .bool?: return v
            default: return nil
            }
        }
        guard let px = present(x), let py = present(y) else {
            return present(x) == nil && present(y) == nil ? 0 : (present(x) == nil ? 1 : -1)
        }
        if case .number(let nx) = px, case .number(let ny) = py { return ny < nx ? -1 : ny > nx ? 1 : 0 }
        let tx = FeatureDetails.text(px) ?? "", ty = FeatureDetails.text(py) ?? ""
        if let mx = moment(tx), let my = moment(ty) { return mx == my ? 0 : (my < mx ? -1 : 1) }
        return ty < tx ? -1 : ty > tx ? 1 : 0
    }

    private static let dateShaped = try? NSRegularExpression(pattern: "^\\d{4}-\\d{2}-\\d{2}([T ]\\d{2}:\\d{2}.*)?$")

    static func isDateShaped(_ text: String) -> Bool {
        dateShaped?.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
    }

    /// The moment a date-shaped value names, in seconds since 1970: with an offset or `Z` as written, a bare day as
    /// midnight UTC, and a time with no offset in this device's zone. Nil when it is not a date.
    static func moment(_ text: String, zone: TimeZone = .current) -> Double? {
        guard isDateShaped(text) else { return nil }
        let t = text.replacingOccurrences(of: " ", with: "T")
        let iso = ISO8601DateFormatter()
        for options: ISO8601DateFormatter.Options in [[.withInternetDateTime, .withFractionalSeconds], [.withInternetDateTime]] {
            iso.formatOptions = options
            if let d = iso.date(from: t) { return d.timeIntervalSince1970 }
        }
        let local = DateFormatter()
        local.locale = Locale(identifier: "en_US_POSIX")
        for (format, tz) in [("yyyy-MM-dd'T'HH:mm:ss.SSS", zone), ("yyyy-MM-dd'T'HH:mm:ss", zone), ("yyyy-MM-dd'T'HH:mm", zone),
                             ("yyyy-MM-dd", TimeZone(identifier: "UTC")!)] {
            local.dateFormat = format
            local.timeZone = tz
            if let d = local.date(from: t) { return d.timeIntervalSince1970 }
        }
        return nil
    }

    /// A short label for a record from its own values: a field called name, title or label when there is one, else the
    /// first text value. Keys in `order` first; system keys, non-text values and GUIDs never name it.
    static func title(_ properties: [String: JSONValue]) -> String? {
        FeatureDetails.title(properties: properties, order: properties.keys.sorted())
    }

    /// What a related row is called in the list: its sort field's value when that is a date ("Nov 30, 2:40 PM"),
    /// because a visit is best known by when it happened; else its first date-shaped value; else its own title; else the
    /// record name.
    static func rowTitle(_ row: RelatedRow, sortField: String?, recordName: String, formatMoment: (String) -> String?) -> String {
        if let sortField, case .string(let v)? = row.properties[sortField], isDateShaped(v), let f = formatMoment(v) { return f }
        for key in row.properties.keys.sorted() where !key.hasPrefix("_") {
            if case .string(let v)? = row.properties[key], isDateShaped(v), let f = formatMoment(v) { return f }
        }
        return title(row.properties) ?? recordName
    }

    /// The line under a row's title: the summary field's value, unless it is the very date the title shows.
    static func rowSubtitle(_ row: RelatedRow, sortField: String?, summaryField: String?, formatMoment: (String) -> String?) -> String? {
        if let summaryField, summaryField == sortField, case .string(let v)? = row.properties[summaryField], isDateShaped(v) { return nil }
        return summary(row, summaryField, formatMoment: formatMoment)
    }

    static func summary(_ row: RelatedRow, _ summaryField: String?, formatMoment: (String) -> String?) -> String? {
        guard let field = summaryField, let v = row.properties[field] else { return nil }
        switch v {
        case .null: return nil
        case .array, .object: return v.jsonString
        case .string(let s):
            if s.isEmpty { return nil }
            if isDateShaped(s), let f = formatMoment(s) { return f }
            return s
        default: return FeatureDetails.text(v)
        }
    }

    /// The record name as it reads after "Add": "Sampling visit" becomes "sampling visit". Left as written in German,
    /// where nouns keep their capital, and when the first word is an acronym ("NPDES sample").
    static func addName(_ recordName: String, language: String) -> String {
        let name = recordName.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty || language.lowercased().hasPrefix("de") { return name }
        let first = name.split(whereSeparator: \.isWhitespace).first.map(String.init) ?? name
        if first.count > 1 && first == first.uppercased() && first != first.lowercased() { return name }
        return name.prefix(1).lowercased() + name.dropFirst()
    }
}

/// A related table read from the portal's related summary, for a collection that is not downloaded (Android
/// `RelatedSectionsLoader`), with this phone's unsent records laid over it.
struct LiveRelated: Equatable {
    var rows: [RelatedRow]
    /// The portal's count, not counting this phone's unsent rows.
    var portalCount: Int
    var capped: Bool
    var canAdd: Bool

    /// `entry` is the table's object from the summary's `related` list. `queued` is this account's own unsent rows for the
    /// collection (a refused or sent one is not in it).
    static func build(entry: JSONValue, queued: [QueueRecord], link: RelatedLink, parentId: String) -> LiveRelated {
        let mine = queued.filter { $0.dataLayerId == link.dataLayerId && $0.layerKey == link.childLayerKey }
        var pending: [RelatedRow] = []
        for q in mine where q.op == "insert" {
            guard let props = q.propertiesJson.flatMap({ JSONValue.parse($0) })?.objectValue,
                  RelatedLinks.belongsTo(props, link: link, parentId: parentId) else { continue }
            pending.append(RelatedRow(globalId: q.globalId, properties: props, pending: true))
        }
        let pendingIds = Set(pending.map(\.globalId))
        let deleted = Set(mine.filter { $0.op == "delete" }.map(\.globalId))
        var fromPortal: [RelatedRow] = []
        for item in entry["latest"]?.arrayValue ?? [] {
            guard let id = item["id"]?.stringValue, !id.isEmpty, !pendingIds.contains(id), !deleted.contains(id) else { continue }
            fromPortal.append(RelatedRow(globalId: id, properties: item["properties"]?.objectValue ?? [:]))
        }
        let count = entry["count"]?.doubleValue.map { Int($0) } ?? fromPortal.count
        var capped = false
        if case .bool(let b)? = entry["countCapped"] { capped = b }
        var canAdd = true
        if case .bool(let b)? = entry["canAdd"] { canAdd = b }
        return LiveRelated(rows: RelatedRows.order(pending + fromPortal, sortField: link.sortField), portalCount: count, capped: capped, canAdd: canAdd)
    }
}
