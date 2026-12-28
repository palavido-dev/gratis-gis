// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Where a pick-a-feature question's features come from: the layer as this phone keeps it for the collection, else the
/// portal with the person's own access when there is a signal, else nowhere (the question says so plainly). The phone
/// only ever holds, or is sent, what the signed-in person may read. Mirrors Android's `PickSource`.
struct PickSource {
    let db: FieldDatabase
    let collectionId: String
    /// Asks the portal, or nil with no sign-in: the search answer for a layer (`layerKey` nil takes the first sublayer).
    var live: ((_ itemId: String, _ layerKey: String?, _ query: String) async -> LiveAnswer?)?
    /// One feature as the portal has it (a GeoJSON collection), or nil when it answers no or cannot be reached.
    var liveOne: ((_ itemId: String, _ layerKey: String, _ featureId: String) async -> Data?)?

    struct LiveAnswer {
        var layerKey: String
        var body: Data
    }

    enum Search: Equatable {
        /// The features of `layerKey`; `kept` is true when they came from the phone's own copy.
        case found(layerKey: String, items: [PickAnswer.Candidate], kept: Bool)
        /// The layer is not kept on this phone and the portal could not be asked.
        case notAvailable
    }

    /// The features to offer for `query`, nearest `near` first. `online` says whether the portal can be asked.
    func search(itemId: String, layerKey wanted: String?, query: String, near: LatLon?, online: Bool) async -> Search {
        let layers = ((try? await db.layers(collectionId: collectionId)) ?? []).filter { $0.dataLayerId == itemId }
        let layer = (wanted ?? "").isEmpty ? layers.first : layers.first { $0.layerKey == wanted }
        if let layer {
            let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
            let rows = q.isEmpty ? ((try? await db.features(collectionId: collectionId, dataLayerId: itemId, layerKey: layer.layerKey)) ?? [])
                : ((try? await db.features(collectionId: collectionId, dataLayerId: itemId, layerKey: layer.layerKey, mentioning: q, orGlobalIds: [])) ?? [])
            let all = rows.compactMap { Self.localCandidate($0.globalId, $0.featureJson) }
            return .found(layerKey: layer.layerKey, items: PickAnswer.rank(all, query: query, near: near), kept: true)
        }
        guard online, let live, let answer = await live(itemId, wanted, query) else { return .notAvailable }
        return .found(layerKey: answer.layerKey, items: PickAnswer.rank(Self.parseOnline(answer.body), query: "", near: near), kept: false)
    }

    /// The name of the feature a stored answer points to, or nil when this person cannot read it (or it is gone).
    func name(of pick: PickAnswer.Pick, online: Bool) async -> String? {
        if pick.unavailable || pick.itemId.isEmpty || pick.layerKey.isEmpty { return nil }
        if let row = try? await db.feature(collectionId: collectionId, dataLayerId: pick.itemId, layerKey: pick.layerKey, globalId: pick.featureId) {
            return Self.localCandidate(pick.featureId, row.featureJson)?.name
        }
        guard online, let liveOne, let body = await liveOne(pick.itemId, pick.layerKey, pick.featureId),
              let text = String(data: body, encoding: .utf8), let root = JSONValue.parse(text),
              case .array(let features)? = root["features"], let first = features.first else { return nil }
        return PickAnswer.label(first["properties"])
    }

    static func localCandidate(_ id: String, _ featureText: String) -> PickAnswer.Candidate? {
        guard let feature = JSONValue.parse(featureText), case .object = feature else { return nil }
        let props = feature["properties"]
        return PickAnswer.Candidate(id: id, name: PickAnswer.label(props) ?? "", at: PickAnswer.representativePoint(feature["geometry"]), haystack: haystack(props))
    }

    /// What the portal answered: a search's `results` (with places) or a page's `features` (without).
    static func parseOnline(_ body: Data) -> [PickAnswer.Candidate] {
        guard let text = String(data: body, encoding: .utf8), let root = JSONValue.parse(text) else { return [] }
        var out: [PickAnswer.Candidate] = []
        if case .array(let results)? = root["results"] {
            for row in results {
                guard let id = row["id"]?.stringValue else { continue }
                var at: LatLon?
                if case .array(let p)? = row["point"], p.count >= 2, case .number(let lon) = p[0], case .number(let lat) = p[1] { at = LatLon(lat: lat, lon: lon) }
                out.append(PickAnswer.Candidate(id: id, name: PickAnswer.label(row["properties"]) ?? "", at: at, haystack: haystack(row["properties"])))
            }
        }
        if case .array(let features)? = root["features"] {
            for row in features {
                let props = row["properties"]
                guard let id = row["id"]?.stringValue ?? props?["_global_id"]?.stringValue else { continue }
                out.append(PickAnswer.Candidate(id: id, name: PickAnswer.label(props) ?? "", at: PickAnswer.representativePoint(row["geometry"]), haystack: haystack(props)))
            }
        }
        return out
    }

    private static func haystack(_ props: JSONValue?) -> String {
        guard case .object(let o)? = props else { return "" }
        return o.filter { !$0.key.hasPrefix("_") }.values.compactMap { $0.stringValue }.joined(separator: " ")
    }
}
