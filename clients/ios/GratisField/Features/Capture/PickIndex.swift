// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import UIKit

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

/// The indexes built for kept layers: each is read once and kept until a write to the feature table (counted by the table
/// itself, so even an edit that keeps a value the same length is seen). At most `keep` layers are held, the ones used last;
/// all are let go on a memory warning and on sign-out. A build runs as its own detached task, so a search that is typed over,
/// or a screen left with Back, does not throw the work away or wait for it.
actor PickIndexCache {
    static let shared = PickIndexCache()
    private struct Entry {
        let writes: Int64
        let order: [String]
        let task: Task<PickIndex, Never>
        var used: Int
        var done = false
    }
    private var entries: [String: Entry] = [:]
    private var clock = 0
    private static let pageSize = 300
    private static let keep = 2

    init() {
        // A big layer's index is megabytes: on a memory warning it is let go and read again when next needed.
        NotificationCenter.default.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil) { [weak self] _ in
            Task { await self?.forget() }
        }
    }

    /// True while this layer's index is being read, so the screen can say it is getting ready.
    func isBuilding(db: FieldDatabase, account: String, collectionId: String, dataLayerId: String, layerKey: String) -> Bool {
        guard let e = entries["\(account)|\(collectionId)|\(dataLayerId)|\(layerKey)"] else { return false }
        return e.writes == db.featureWrites.value && !e.done
    }

    func index(db: FieldDatabase, account: String, collectionId: String, dataLayerId: String, layerKey: String, order: [String]) async -> PickIndex {
        let key = "\(account)|\(collectionId)|\(dataLayerId)|\(layerKey)"
        let writes = db.featureWrites.value
        clock += 1
        if var have = entries[key], have.writes == writes, have.order == order {
            have.used = clock
            entries[key] = have
            let built = await have.task.value
            if entries[key]?.writes == writes { entries[key]?.done = true }
            return built
        }
        entries[key]?.task.cancel()
        let task = Task.detached(priority: .userInitiated) { () -> PickIndex in
            var built = PickIndex()
            var after = ""
            while !Task.isCancelled {
                guard let rows = try? await db.featurePage(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, after: after, limit: Self.pageSize),
                      let last = rows.last else { break }
                for row in rows { built.add(id: row.globalId, featureText: row.featureJson, order: order) }
                after = last.globalId
            }
            return built
        }
        entries[key] = Entry(writes: writes, order: order, task: task, used: clock)
        while entries.count > Self.keep, let oldest = entries.min(by: { $0.value.used < $1.value.used })?.key {
            entries[oldest]?.task.cancel()
            entries[oldest] = nil
        }
        let built = await task.value
        if entries[key]?.writes == writes { entries[key]?.done = true }
        return built
    }

    func forget() {
        for e in entries.values { e.task.cancel() }
        entries.removeAll()
    }
}
