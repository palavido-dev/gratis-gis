// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A feature of another layer picked on a form. Only the reference is stored (`{ itemId, layerKey, featureId }`, the
/// featureId being the feature's stable global id); the name shown is looked up when the form is shown, so a feature the
/// reader cannot see, or one that was deleted, reads as not available. The same answer and naming rule as the web form and
/// Android's `PickAnswer`.
enum PickAnswer {
    /// The most features the list shows at once.
    static let listLimit = 50

    /// The reference an answer holds. `unavailable` is the mark the portal writes when the saver could not read the feature.
    struct Pick: Equatable {
        var itemId: String
        var layerKey: String
        var featureId: String
        var unavailable = false
    }

    /// The reference a stored answer holds, or nil when it holds none.
    static func read(_ answer: JSONValue?) -> Pick? {
        guard case .object(let o)? = answer, case .string(let id)? = o["featureId"], !id.isEmpty else { return nil }
        var unavailable = false
        if case .bool(true)? = o["unavailable"] { unavailable = true }
        return Pick(itemId: o["itemId"]?.stringValue ?? "", layerKey: o["layerKey"]?.stringValue ?? "", featureId: id, unavailable: unavailable)
    }

    /// The answer for a feature picked: the reference and nothing else.
    static func answer(itemId: String, layerKey: String, featureId: String) -> JSONValue {
        .object(["itemId": .string(itemId), "layerKey": .string(layerKey), "featureId": .string(featureId)])
    }

    private static let nameKeys: Set<String> = ["name", "title", "label", "site_name", "sitename"]

    /// The field names of a layer, in the layer's own order: from its stored `FeatureField[]` text or the item's list.
    static func fieldNames(_ fields: JSONValue?) -> [String] {
        guard case .array(let a)? = fields else { return [] }
        return a.compactMap { $0["name"]?.stringValue }
    }

    static func fieldNames(json: String?) -> [String] { fieldNames(json.flatMap { JSONValue.parse($0) }) }

    /// The name of a feature, the same on the web and both phones: the first of the layer's fields called name, title,
    /// label, site_name or sitename that holds text, else the first field in the layer's own order that does (`order`; any
    /// other value follows by name). Only text names a feature: numbers, yes/no, system keys (leading _), GUIDs and dates
    /// do not. More than 60 characters are cut to 57 and "...".
    static func label(_ properties: JSONValue?, order: [String] = []) -> String? {
        guard case .object(let props)? = properties else { return nil }
        func usable(_ v: JSONValue?) -> String? {
            guard case .string(let raw)? = v else { return nil }
            let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if s.isEmpty || isUuid(s) || RelatedRows.isDateShaped(s) { return nil }
            return s.count > 60 ? String(s.prefix(57)) + "..." : s
        }
        let keys = order + props.keys.filter { !order.contains($0) }.sorted()
        for k in keys where nameKeys.contains(k.lowercased()) { if let t = usable(props[k]) { return t } }
        for k in keys where !k.hasPrefix("_") { if let t = usable(props[k]) { return t } }
        return nil
    }

    private static func isUuid(_ s: String) -> Bool {
        s.range(of: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", options: .regularExpression) != nil
    }

    /// The most characters of a feature's values a search looks at, so one huge field cannot fill memory.
    static let searchTextChars = 300

    /// What a search looks at besides the name, the same on both phones and for a feature read from the phone or from the
    /// portal (fixtures/pick-search-text-cases.json): the values of the fields in the layer's own order (`order`; any other
    /// field follows by name), joined with a space, lower case, cut at `searchTextChars`. Only text and numbers count (a
    /// whole number has no decimals); system keys (leading _), yes/no, empty text and nothing at all are left out.
    static func searchText(_ properties: JSONValue?, order: [String] = []) -> String {
        guard case .object(let o)? = properties else { return "" }
        var out = ""
        for key in order + o.keys.filter({ !order.contains($0) }).sorted() where !key.hasPrefix("_") {
            let text: String
            switch o[key] {
            case .string(let s)?: text = s
            case .number(let n)?:
                if !n.isFinite { continue }
                text = n == n.rounded() && abs(n) < 1e15 ? String(Int64(n)) : String(n)
            default: continue
            }
            if text.isEmpty { continue }
            out += (out.isEmpty ? "" : " ") + text
            if out.count > searchTextChars { break }
        }
        return String(out.lowercased().prefix(searchTextChars))
    }

    /// One feature offered in the list. `at` is a representative point, when the feature has a place.
    struct Candidate: Equatable {
        var id: String
        var name: String
        var at: LatLon?
        var haystack = ""
    }

    /// The average of every position in a GeoJSON geometry, or nil for none. Good enough to say which is nearest.
    static func representativePoint(_ geometry: JSONValue?) -> LatLon? {
        var n = 0.0, lat = 0.0, lon = 0.0
        func walk(_ v: JSONValue?) {
            guard case .array(let a)? = v else { return }
            if a.count >= 2, case .number(let x) = a[0], case .number(let y) = a[1] {
                lon += x
                lat += y
                n += 1
            } else {
                a.forEach { walk($0) }
            }
        }
        walk(geometry?["coordinates"])
        return n == 0 ? nil : LatLon(lat: lat / n, lon: lon / n)
    }

    /// `all` narrowed to those whose name or values hold `query` (case ignored; empty keeps all), nearest `near` first when
    /// the phone knows where it is, else by name, at most `limit`. A feature with no place sorts after those with one.
    static func rank(_ all: [Candidate], query: String, near: LatLon?, limit: Int = listLimit) -> [Candidate] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let kept = q.isEmpty ? all : all.filter { $0.name.lowercased().contains(q) || $0.haystack.lowercased().contains(q) }
        let ordered: [Candidate]
        if let near {
            func away(_ c: Candidate) -> Double? { c.at.map { Geo.distanceM(near.lat, near.lon, $0.lat, $0.lon) } }
            ordered = kept.sorted { a, b in
                switch (away(a), away(b)) {
                case let (x?, y?): return x != y ? x < y : a.name.lowercased() < b.name.lowercased()
                case (nil, nil): return a.name.lowercased() < b.name.lowercased()
                case (_?, nil): return true
                case (nil, _?): return false
                }
            }
        } else {
            ordered = kept.sorted { $0.name.lowercased() < $1.name.lowercased() }
        }
        return Array(ordered.prefix(limit))
    }

    /// The text that must appear in a stored row's JSON for it to match `query` (the database call makes the LIKE wildcards literal).
    static func likeText(_ query: String) -> String { query.trimmingCharacters(in: .whitespacesAndNewlines) }

    /// "A feature of another layer", or the unavailable words, for a readout.
    static func describe(_ answer: JSONValue?) -> String? {
        guard let pick = read(answer) else { return nil }
        return String(localized: pick.unavailable ? "pick_gone" : "pick_words")
    }
}
