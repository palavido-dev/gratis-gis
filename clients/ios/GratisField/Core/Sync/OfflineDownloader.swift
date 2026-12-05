// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What the portal gives the downloader. A protocol so the rules can be tested without a network.
protocol DownloadAPI {
    func getItem(id: String) async throws -> ItemSummary
    func getLayerGeoJson(dataLayerId: String, layerKey: String, bbox: Box?, limit: Int?,
                         cursor: String?, at: String?, dataCollectionId: String?) async throws -> Data
    /// The layer's head cursor: `GET .../delta?since=0&limit=1`.
    func layerHeadVersion(dataLayerId: String, layerKey: String) async throws -> Int64
}

/// Live status for the screen while the download runs.
struct DownloadProgress: Equatable {
    enum Phase: Equatable { case resolving, features, forms, picklists, done }
    var phase: Phase = .resolving
    var detail = ""
    var layers = 0
    var features = 0
    var forms = 0
    var shortfalls: [String] = []
    /// Labels of the layers whose features were limited to the offline areas because the layer is large.
    var limitedLayers: [String] = []
}

/// Take a data_collection offline: resolve its map's editable layers, cache their
/// features and schemas, fetch bound forms and the pick lists they use. Mirrors
/// Android's OfflineDownloader (and `downloadDeployment` in the web client).
///
/// This slice always pulls a layer in full; delta refresh and basemap packages
/// arrive with the offline slice. A layer is cached whole, except that a layer
/// with more than `DownloadRules.limitToAreasAbove` features is pulled only
/// inside the box around the collection's offline areas.
///
/// The cached copy belongs to the account that downloaded it. Downloading a copy
/// another account (or no recorded account) left on the device first drops its
/// features, so nothing that account could read is carried over.
///
/// A failure in one layer, form or pick list is a shortfall, reported and kept
/// going past; only a cancelled run stops. A run in which no layer's features
/// could be fetched does not claim the collection was downloaded.
final class OfflineDownloader {
    private let api: DownloadAPI
    private let db: FieldDatabase
    private let schemaHash: (JSONValue) async throws -> String
    private let clock: () -> Date

    /// Page size for the keyset-paged full GeoJSON pull.
    static let fullPageLimit = 5_000

    init(api: DownloadAPI, db: FieldDatabase, schemaHash: @escaping (JSONValue) async throws -> String,
         clock: @escaping () -> Date = Date.init) {
        self.api = api
        self.db = db
        self.schemaHash = schemaHash
        self.clock = clock
    }

    enum DownloadError: Error, LocalizedError {
        case noData(String)
        case noMap
        var errorDescription: String? {
            switch self {
            case .noData(let id): return "Collection \(id) has no data"
            case .noMap: return "Collection has no map"
            }
        }
    }

    @discardableResult
    func download(_ collection: ItemSummary, scope: AccountScope, onProgress: @escaping (DownloadProgress) -> Void) async throws -> DownloadProgress {
        var progress = DownloadProgress()
        func report(_ change: (inout DownloadProgress) -> Void) { change(&progress); onProgress(progress) }
        var shortfalls: [String] = []
        func shortfall(_ text: String) { shortfalls.append(text); report { $0.shortfalls = shortfalls } }

        guard let data = collection.data else { throw DownloadError.noData(collection.id) }
        guard let mapId = data["mapId"]?.stringValue, !mapId.isEmpty else { throw DownloadError.noMap }

        let stored = try await db.collection(id: collection.id)
        if let stored, !scope.ownsCollection(stored) {
            // Another account's copy: its rows were read with that account's access. Start from nothing.
            try await db.deleteFeatures(collectionId: collection.id)
            try await db.deleteLayers(collectionId: collection.id)
        }
        let own = stored.map(scope.ownsCollection) ?? false
        var priorLayers: [LayerRecord] = []
        if own { priorLayers = try await db.layers(collectionId: collection.id) }
        // A refresh keeps the previous stamp until this run finishes: a refresh that fails
        // part way must not make the data on the device read as never downloaded.
        let priorDownloadedAt = own ? stored?.downloadedAt : nil
        let envelope = DownloadRules.offlineAreaEnvelope(data)

        let map = try await api.getItem(id: mapId)
        var featureCounts: [String: Int64] = [:]
        let layers = try await resolveLayers(collection: collection, map: map, prior: priorLayers,
                                             shortfalls: &shortfalls, featureCounts: &featureCounts)
        if !shortfalls.isEmpty { report { $0.shortfalls = shortfalls } }

        func record(downloadedAt: String?) -> CollectionRecord {
            CollectionRecord(id: collection.id, title: collection.title, mapId: mapId, dataJson: data.jsonString,
                             downloadedAt: downloadedAt, ownerUserId: scope.userId, portal: scope.portal)
        }
        try await db.upsert(record(downloadedAt: priorDownloadedAt))
        try await db.replaceLayers(collectionId: collection.id, with: layers)
        report { $0.phase = .features; $0.layers = layers.count }

        let runStamp = DownloadRules.stamp(clock())
        var featureCount = 0
        var layersPulled = 0
        var layersAfter = layers
        var limited: [String] = []
        for (index, layer) in layers.enumerated() {
            report { $0.detail = layer.label }
            do {
                let count = featureCounts["\(layer.dataLayerId):\(layer.layerKey)"]
                // No count this run (its item could not be read) keeps the box the cache already has,
                // rather than pulling a large layer whole.
                let have = DownloadRules.decodeBox(layer.syncBboxJson)
                let want = (count == nil && have != nil) ? have : DownloadRules.fullPullBox(featureCount: count, envelope: envelope)
                let (updated, written) = try await pullFullAndSeed(collectionId: collection.id, layer: layer, runStamp: runStamp, bbox: want)
                layersAfter[index] = updated
                if updated.syncBboxJson != nil {
                    limited.append(layer.label)
                    report { $0.limitedLayers = limited }
                }
                try await db.upsert(updated)
                featureCount += written
                layersPulled += 1
                report { $0.features = featureCount }
            } catch {
                try Task.checkCancellation()
                shortfall("\(layer.label): \(AppModel.describe(error))")
            }
        }

        // Bound forms.
        report { $0.phase = .forms }
        var formCount = 0
        var pickListIds: [String] = []
        func addPickLists(_ ids: [String]) { for id in ids where !pickListIds.contains(id) { pickListIds.append(id) } }
        for layer in layersAfter { addPickLists(PickListRefs.fromFields(layer.fieldsJson)) }
        var formIds: [String] = []
        for id in layersAfter.compactMap(\.boundFormItemId) where !formIds.contains(id) { formIds.append(id) }
        let cachedAt = DownloadRules.stamp(clock())
        for formId in formIds {
            do {
                let form = try await api.getItem(id: formId)
                guard let schema = form.data else { throw DownloadError.noData(formId) }
                try await db.upsert(FormRecord(id: formId, schemaJson: schema.jsonString,
                                               requiredEngineVersion: schema["requiredEngineVersion"]?.intValue, cachedAt: cachedAt))
                addPickLists(PickListRefs.fromQuestions(schema["questions"]))
                formCount += 1
                report { $0.forms = formCount }
            } catch {
                try Task.checkCancellation()
                shortfall("form \(formId.prefix(8)): \(AppModel.describe(error))")
            }
        }

        // Pick lists, kept in the form table under a prefixed key.
        report { $0.phase = .picklists }
        for listId in pickListIds {
            do {
                let list = try await api.getItem(id: listId)
                guard let listData = list.data else { throw DownloadError.noData(listId) }
                try await db.upsert(FormRecord(id: PickListRefs.key(listId), schemaJson: listData.jsonString,
                                               requiredEngineVersion: nil, cachedAt: cachedAt))
            } catch {
                try Task.checkCancellation()
                shortfall("pick list \(listId.prefix(8)): \(AppModel.describe(error))")
            }
        }

        let fetchedAny = layers.isEmpty || layersPulled > 0
        try await db.upsert(record(downloadedAt: fetchedAny ? runStamp : priorDownloadedAt))
        // Features of layers the map no longer has cannot be opened from this collection.
        if fetchedAny {
            for gone in DownloadRules.layersToPrune(cached: try await db.cachedLayers(collectionId: collection.id), current: layers) {
                try await db.deleteFeatures(collectionId: collection.id, dataLayerId: gone.dataLayerId, layerKey: gone.layerKey)
            }
        }
        report { $0.phase = .done; $0.detail = "" }
        return progress
    }

    /// Full replace plus seed. The head cursor is read FIRST: a write that commits during the
    /// download is then newer than the stored cursor and the next delta delivers it again.
    /// The GeoJSON is walked with keyset paging (`limit`, then `cursor` and `at` pinned to the
    /// first page's `asOf`). Each page is written as it arrives under a stamp of its own, and
    /// rows from before this pull are removed only once every page has arrived, so a pull that
    /// stops part way never leaves the layer empty.
    private func pullFullAndSeed(collectionId: String, layer: LayerRecord, runStamp: String, bbox: Box?) async throws -> (LayerRecord, Int) {
        let seeded = try await seedCursor(layer)
        let stamp = DownloadRules.fullPullStamp(now: clock(), runStamp: runStamp)
        var written = 0
        var cursor: String?
        var at: String?
        var seen = Set<String>()
        while true {
            let data = try await api.getLayerGeoJson(dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, bbox: bbox,
                                                     limit: Self.fullPageLimit, cursor: cursor, at: at, dataCollectionId: collectionId)
            guard let body = try? JSONDecoder().decode(JSONValue.self, from: data) else {
                throw PortalError.server(status: 200, message: "The portal's answer was not what the app expects (layer features)")
            }
            let rows: [FeatureRecord] = (body["features"]?.arrayValue ?? []).map { f in
                let id = f["properties"]?["_global_id"]?.stringValue ?? f["id"]?.stringValue ?? DownloadRules.stableId(f)
                return FeatureRecord(collectionId: collectionId, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey,
                                     globalId: id, featureJson: f.jsonString, cachedAt: stamp)
            }
            if !rows.isEmpty { try await db.insertFeatures(rows) }
            written += rows.count
            if at == nil { at = body["asOf"]?.stringValue }
            // A repeated cursor would loop forever; treat it as the end.
            guard let next = body["nextCursor"]?.stringValue, seen.insert(next).inserted else { break }
            cursor = next
        }
        try await db.deleteStaleFeatures(collectionId: collectionId, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, stamp: stamp)
        var updated = layer
        updated.syncVersion = seeded
        updated.syncBboxJson = DownloadRules.encodeBox(bbox)
        return (updated, written)
    }

    /// Nil when the endpoint is unavailable, so the next run pulls in full again.
    private func seedCursor(_ layer: LayerRecord) async throws -> Int64? {
        do { return try await api.layerHeadVersion(dataLayerId: layer.dataLayerId, layerKey: layer.layerKey) }
        catch {
            if Task.isCancelled { throw CancellationError() }
            return nil
        }
    }

    /// The map's editable layers. A data-layer item that could not be fetched this time
    /// (timeout, 5xx, auth) keeps the layer rows the device already has for it, with a
    /// shortfall. Only an item the server says is gone (404) is dropped, and that is reported too.
    private func resolveLayers(collection: ItemSummary, map: ItemSummary, prior: [LayerRecord],
                               shortfalls: inout [String], featureCounts: inout [String: Int64]) async throws -> [LayerRecord] {
        guard let mapData = map.data else { return [] }
        let bindings = collection.data?["formBindings"]
        struct Ref { let dataLayerId: String; let layerKey: String?; let mapLayerEditable: Bool }
        var refs: [Ref] = []
        var refKeys = Set<String>()
        for ml in mapData["layers"]?.arrayValue ?? [] {
            guard let source = ml["source"], source["kind"]?.stringValue == "data-layer",
                  let itemId = source["itemId"]?.stringValue else { continue }
            let key = source["layerKey"]?.stringValue
            let editable = ml["interactions"]?["editingEnabled"]?.boolValue != false
            if refKeys.insert("\(itemId):\(key ?? "")").inserted { refs.append(Ref(dataLayerId: itemId, layerKey: key, mapLayerEditable: editable)) }
        }
        var items: [String: ItemSummary] = [:]
        var unreachable = Set<String>()
        var fetched = Set<String>()
        for ref in refs where fetched.insert(ref.dataLayerId).inserted {
            do {
                items[ref.dataLayerId] = try await api.getItem(id: ref.dataLayerId)
            } catch {
                try Task.checkCancellation()
                if case PortalError.notFound = error {
                    shortfalls.append("layer \(ref.dataLayerId.prefix(8)): no longer available")
                } else {
                    unreachable.insert(ref.dataLayerId)
                    shortfalls.append("layer \(ref.dataLayerId.prefix(8)): \(AppModel.describe(error))")
                }
            }
        }
        var out: [LayerRecord] = []
        var seen = Set<String>()
        for ref in refs {
            if unreachable.contains(ref.dataLayerId) {
                for p in prior where p.dataLayerId == ref.dataLayerId {
                    if seen.insert("\(p.dataLayerId):\(p.layerKey)").inserted { out.append(p) }
                }
                continue
            }
            guard let item = items[ref.dataLayerId], let data = item.data,
                  data["version"]?.intValue == 3, let sublayers = data["layers"]?.arrayValue else { continue }
            let sub: JSONValue?
            if let wanted = ref.layerKey {
                sub = sublayers.first { $0["id"]?.stringValue == wanted }
            } else {
                sub = sublayers.first { $0["geometryType"]?.stringValue != nil }
            }
            guard let sub, let subId = sub["id"]?.stringValue, seen.insert("\(item.id):\(subId)").inserted else { continue }
            let fields = sub["fields"] ?? .array([])
            if let n = sub["featureCount"]?.doubleValue, n.isFinite, n >= 0 { featureCounts["\(item.id):\(subId)"] = Int64(n) }
            // A prior copy's cursor is not carried over here: this slice always pulls in full.
            out.append(LayerRecord(
                collectionId: collection.id, dataLayerId: item.id, layerKey: subId,
                label: sub["label"]?.stringValue ?? subId,
                geometryType: sub["geometryType"]?.stringValue,
                fieldsJson: fields.jsonString,
                schemaHash: try await schemaHash(fields),
                editingPolicy: sub["editingPolicy"]?.stringValue ?? "all-rows",
                addable: sub["editingEnabled"]?.boolValue != false && ref.mapLayerEditable,
                boundFormItemId: bindings?[subId]?["formItemId"]?.stringValue,
                syncVersion: nil, syncBboxJson: nil,
                // Only an explicit false refuses attachments; a missing flag means on.
                attachmentsEnabled: sub["attachmentsEnabled"]?.boolValue != false))
        }
        return out
    }
}
