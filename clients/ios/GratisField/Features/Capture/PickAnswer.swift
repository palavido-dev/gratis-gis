// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A feature of another layer picked on a form. Only the reference is stored (`{ itemId, layerKey, featureId }`, the
/// featureId being the feature's stable global id); the name shown is looked up when the form is shown, so a feature the
/// reader cannot see, or one that was deleted, reads as not available. The same answer and naming rule as the web form and
/// Android's `PickAnswer`.
enum PickAnswer {
    private static let maxLabel = 60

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

    /// A short name for a feature: its first filled text or number attribute (system keys that start with _ are skipped).
    /// The portal writes properties as stored JSON, which orders keys shortest first, then by their bytes. Android reads them
    /// in the order written; a Swift dictionary has no order, so the same order is rebuilt here and both phones pick the same name.
    static func label(_ properties: JSONValue?) -> String? {
        guard case .object(let props)? = properties else { return nil }
        for key in props.keys.sorted(by: { $0.utf8.count != $1.utf8.count ? $0.utf8.count < $1.utf8.count : $0.utf8.lexicographicallyPrecedes($1.utf8) }) where !key.hasPrefix("_") {
            let text: String
            switch props[key] {
            case .string(let s)?: text = s
            case .number(let n)?: text = n == n.rounded() && abs(n) < 1e15 ? String(Int64(n)) : String(n)
            default: continue
            }
            let s = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if s.isEmpty { continue }
            return s.count > maxLabel ? String(s.prefix(maxLabel - 1)) + "\u{2026}" : s
        }
        return nil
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
