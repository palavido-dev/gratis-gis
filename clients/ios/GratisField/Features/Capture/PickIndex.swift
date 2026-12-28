// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A compact, searchable index of one layer's features for the pick-a-feature list: for each feature its id, its name, the
/// words of its field values (never its coordinates, so a search for "12" does not match a place) and one point. A layer of
/// 100,000 features is read once, a page at a time, and parsed once; every search after that touches only this index, never
/// the stored JSON. Only the best `PickAnswer.listLimit` become list rows. Mirrors Android's `PickIndex`.
struct PickIndex {
    private(set) var ids: [String] = []
    private var names: [String] = []
    private var lowerNames: [String] = []
    private var values: [String] = []
    private var lat: [Double] = []
    private var lon: [Double] = []
    private static let maxValuesChars = 300

    var count: Int { ids.count }

    /// Adds one stored feature (its GeoJSON text); text that is not a feature is left out.
    mutating func add(id: String, featureText: String, order: [String]) {
        guard let feature = JSONValue.parse(featureText), case .object = feature else { return }
        let props = feature["properties"]
        let name = PickAnswer.label(props, order: order) ?? ""
        let at = PickAnswer.representativePoint(feature["geometry"])
        ids.append(id)
        names.append(name)
        lowerNames.append(name.lowercased())
        values.append(Self.valuesOf(props))
        lat.append(at?.lat ?? .nan)
        lon.append(at?.lon ?? .nan)
    }

    /// The text values of the fields, lower case, joined: what a search looks at. Capped, so one huge field cannot fill memory.
    private static func valuesOf(_ props: JSONValue?) -> String {
        guard case .object(let o)? = props else { return "" }
        var out = ""
        for key in o.keys.sorted() where !key.hasPrefix("_") {
            guard case .string(let s)? = o[key] else {
                if case .number(let n)? = o[key] { out += (out.isEmpty ? "" : " ") + (n == n.rounded() && abs(n) < 1e15 ? String(Int64(n)) : String(n)) }
                continue
            }
            out += (out.isEmpty ? "" : " ") + s
            if out.count > maxValuesChars { break }
        }
        return String(out.lowercased().prefix(maxValuesChars))
    }

    /// The features matching `query` (the name or any field value holds it, case ignored; empty keeps all), nearest `near`
    /// first, else by name, at most `limit`. A feature with no place comes after those with one.
    func query(_ query: String, near: LatLon?, limit: Int = PickAnswer.listLimit) -> [PickAnswer.Candidate] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let cosLat = near.map { cos($0.lat * .pi / 180) } ?? 1
        func rank(_ i: Int) -> Double {
            guard let near else { return 0 }
            if lat[i].isNaN { return .greatestFiniteMagnitude }
            let dy = lat[i] - near.lat
            let dx = (lon[i] - near.lon) * cosLat
            return dx * dx + dy * dy
        }
        func better(_ a: Int, _ b: Int) -> Bool {
            let ra = rank(a), rb = rank(b)
            return ra != rb ? ra < rb : lowerNames[a] < lowerNames[b]
        }
        // The best `limit` so far, kept in order; a feature that cannot beat the worst of them is dropped at once.
        var best: [Int] = []
        for i in ids.indices {
            if !q.isEmpty && !lowerNames[i].contains(q) && !values[i].contains(q) { continue }
            if best.count == limit, !better(i, best[best.count - 1]) { continue }
            var at = best.count
            while at > 0 && better(i, best[at - 1]) { at -= 1 }
            best.insert(i, at: at)
            if best.count > limit { best.removeLast() }
        }
        return best.map { i in PickAnswer.Candidate(id: ids[i], name: names[i], at: lat[i].isNaN ? nil : LatLon(lat: lat[i], lon: lon[i])) }
    }
}

/// The indexes built for kept layers: each is read once and kept until the layer's rows change (checked on every use). A
/// build runs as its own task, so a search that is typed over does not throw the work away.
actor PickIndexCache {
    static let shared = PickIndexCache()
    private struct Entry {
        let signature: String
        let task: Task<PickIndex, Never>
    }
    private var entries: [String: Entry] = [:]
    private static let pageSize = 300

    func index(db: FieldDatabase, collectionId: String, dataLayerId: String, layerKey: String, order: [String]) async -> PickIndex {
        let sig = (try? await db.featureSignature(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey)) ?? (0, nil, 0)
        let signature = "\(sig.count)|\(sig.newest ?? "")|\(sig.bytes)|\(order.joined(separator: ","))"
        let key = "\(collectionId)|\(dataLayerId)|\(layerKey)"
        if let have = entries[key], have.signature == signature { return await have.task.value }
        let task = Task.detached(priority: .userInitiated) { () -> PickIndex in
            var built = PickIndex()
            var after = ""
            while true {
                guard let rows = try? await db.featurePage(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, after: after, limit: Self.pageSize),
                      let last = rows.last else { break }
                for row in rows { built.add(id: row.globalId, featureText: row.featureJson, order: order) }
                after = last.globalId
            }
            return built
        }
        entries[key] = Entry(signature: signature, task: task)
        return await task.value
    }

    func forget() { entries.removeAll() }
}
