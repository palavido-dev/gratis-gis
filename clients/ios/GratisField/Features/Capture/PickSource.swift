// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Where a pick-a-feature question's features come from: the layer as this phone keeps it for the collection, else the
/// portal with the person's own access when there is a signal, else nowhere (the question says so plainly). The phone
/// only ever holds, or is sent, what the signed-in person may read. Mirrors Android's `PickSource`.
struct PickSource {
    let db: FieldDatabase
    let collectionId: String
    /// Who is signed in, so an index built from their copy is never used for another account.
    var account = ""
    /// Asks the portal, or nil with no sign-in: the search answer for a layer (`layerKey` nil takes the first sublayer).
    var live: ((_ itemId: String, _ layerKey: String?, _ query: String, _ bbox: String?) async -> LiveAnswer?)?
    /// One feature as the portal has it (a GeoJSON collection), or nil when it answers no or cannot be reached.
    var liveOne: ((_ itemId: String, _ layerKey: String, _ featureId: String) async -> (body: Data, order: [String])?)?

    struct LiveAnswer {
        var layerKey: String
        /// The layer's field names in its own order, which decide a feature's name.
        var order: [String]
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
        var local: Search?
        if let layer {
            let order = PickAnswer.fieldNames(json: layer.fieldsJson)
            let index = await PickIndexCache.shared.index(db: db, account: account, collectionId: collectionId, dataLayerId: itemId, layerKey: layer.layerKey, order: order)
            if index.count > 0 {
                let items = index.query(query, near: near)
                local = .found(layerKey: layer.layerKey, items: items, kept: true)
                // A kept layer can be clipped to the downloaded area, so a feature outside it is not here: with nothing found on
                // the phone and a signal, the portal is asked too (with the person's own access).
                if !items.isEmpty || !online { return .found(layerKey: layer.layerKey, items: items, kept: true) }
            }
        }
        guard online, let live else { return local ?? .notAvailable }
        // A first list (no search typed) asks for the features around the person, so it can be nearest first; if there are
        // none there, the layer's first page is used instead.
        let around = query.trimmingCharacters(in: .whitespaces).isEmpty ? near.map(Self.aroundBox) : nil
        var found: LiveAnswer?
        if let around, let a = await live(itemId, wanted, query, around), !Self.parseOnline(a.body, order: a.order).isEmpty { found = a }
        if found == nil { found = await live(itemId, wanted, query, nil) }
        guard let answer = found else { return local ?? .notAvailable }
        return .found(layerKey: answer.layerKey, items: PickAnswer.rank(Self.parseOnline(answer.body, order: answer.order), query: "", near: near), kept: false)
    }

    /// `west,south,east,north` about 20 km across, around `near`.
    static func aroundBox(_ near: LatLon) -> String {
        let d = 0.1
        return "\(near.lon - d),\(near.lat - d),\(near.lon + d),\(near.lat + d)"
    }

    /// Whether a layer's features can be offered now: kept on this phone with rows, or the portal can be asked.
    func reachable(itemId: String, layerKey wanted: String?, online: Bool) async -> Bool {
        if online { return true }
        let layers = ((try? await db.layers(collectionId: collectionId)) ?? []).filter { $0.dataLayerId == itemId }
        guard let layer = (wanted ?? "").isEmpty ? layers.first : layers.first(where: { $0.layerKey == wanted }) else { return false }
        return (try? await db.featureHasRows(collectionId: collectionId, dataLayerId: itemId, layerKey: layer.layerKey)) ?? false
    }

    /// Where the names of features picked from the portal are kept for offline use (nil keeps none).
    var names: PickNames? = PickNames.shared

    /// A feature was picked from the list: keep its name for a form opened offline later.
    func remember(_ pick: PickAnswer.Pick, name: String) { names?.remember(account: account, pick: pick, name: name) }

    /// The name of the feature a stored answer points to, or nil when this person cannot read it (or it is gone).
    func name(of pick: PickAnswer.Pick, online: Bool) async -> String? {
        if pick.unavailable || pick.itemId.isEmpty || pick.layerKey.isEmpty { return nil }
        if let row = try? await db.feature(collectionId: collectionId, dataLayerId: pick.itemId, layerKey: pick.layerKey, globalId: pick.featureId) {
            let layers = (try? await db.layers(collectionId: collectionId)) ?? []
            let order = PickAnswer.fieldNames(json: layers.first { $0.dataLayerId == pick.itemId && $0.layerKey == pick.layerKey }?.fieldsJson)
            return Self.localCandidate(pick.featureId, row.featureJson, order)?.name
        }
        // Not in a copy kept on this phone and the portal cannot be asked: the name kept when it was picked, if any.
        let kept = names?.recall(account: account, pick: pick)
        guard online, let liveOne, let one = await liveOne(pick.itemId, pick.layerKey, pick.featureId),
              let text = String(data: one.body, encoding: .utf8), let root = JSONValue.parse(text),
              case .array(let features)? = root["features"] else { return kept }
        // The portal answered: the name is kept fresh, and dropped when it says the person can no longer read the feature.
        guard let first = features.first else {
            names?.forget(account: account, pick: pick)
            return nil
        }
        let name = PickAnswer.label(first["properties"], order: one.order)
        if let name { names?.remember(account: account, pick: pick, name: name) }
        return name
    }

    static func localCandidate(_ id: String, _ featureText: String, _ order: [String]) -> PickAnswer.Candidate? {
        guard let feature = JSONValue.parse(featureText), case .object = feature else { return nil }
        let props = feature["properties"]
        return PickAnswer.Candidate(id: id, name: PickAnswer.label(props, order: order) ?? "", at: PickAnswer.representativePoint(feature["geometry"]), haystack: PickAnswer.searchText(props, order: order))
    }

    /// What the portal answered: a search's `results` (with places) or a page's `features` (without).
    static func parseOnline(_ body: Data, order: [String]) -> [PickAnswer.Candidate] {
        guard let text = String(data: body, encoding: .utf8), let root = JSONValue.parse(text) else { return [] }
        var out: [PickAnswer.Candidate] = []
        if case .array(let results)? = root["results"] {
            for row in results {
                guard let id = row["id"]?.stringValue else { continue }
                var at: LatLon?
                if case .array(let p)? = row["point"], p.count >= 2, case .number(let lon) = p[0], case .number(let lat) = p[1] { at = LatLon(lat: lat, lon: lon) }
                out.append(PickAnswer.Candidate(id: id, name: PickAnswer.label(row["properties"], order: order) ?? "", at: at, haystack: PickAnswer.searchText(row["properties"], order: order)))
            }
        }
        if case .array(let features)? = root["features"] {
            for row in features {
                let props = row["properties"]
                guard let id = row["id"]?.stringValue ?? props?["_global_id"]?.stringValue else { continue }
                out.append(PickAnswer.Candidate(id: id, name: PickAnswer.label(props, order: order) ?? "", at: PickAnswer.representativePoint(row["geometry"]), haystack: PickAnswer.searchText(props, order: order)))
            }
        }
        return out
    }
}
