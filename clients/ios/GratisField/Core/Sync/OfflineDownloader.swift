// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What the portal gives the downloader. A protocol so the rules can be tested without a network.
protocol DownloadAPI: AnyObject, RuleListAPI {
    func getItem(id: String) async throws -> ItemSummary
    /// What the account may do on each layer of the collection; nil when the portal cannot say.
    func fieldAccess(collectionId: String) async -> CollectionFieldAccess?
    func getLayerGeoJson(dataLayerId: String, layerKey: String, bbox: Box?, limit: Int?,
                         cursor: String?, at: String?, dataCollectionId: String?) async throws -> Data
    /// The layer's head cursor: `GET .../delta?since=0&limit=1`.
    func layerHeadVersion(dataLayerId: String, layerKey: String) async throws -> LayerHead
    func layerDelta(dataLayerId: String, layerKey: String, since: Int64, limit: Int?, after: String?, bbox: Box?) async throws -> LayerDeltaResponse
    /// The head and the change pages that also carry the access fingerprint (for a layer read by the person's own access).
    func layerHeadWithAccess(dataLayerId: String, layerKey: String) async throws -> LayerHead
    func layerDeltaWithAccess(dataLayerId: String, layerKey: String, since: Int64, limit: Int?, after: String?, bbox: Box?) async throws -> LayerDeltaResponse
    func listOfflineAreas(collectionId: String) async throws -> OfflineAreasResponse
    func downloadOfflinePackage(collectionId: String, packageId: String, to destination: URL,
                                onProgress: @escaping (_ received: Int64, _ total: Int64?) -> Void) async throws
    /// `GET /api/items?type=basemap&full=1`: the org's basemap library, for the map's picker.
    func listBasemaps(limit: Int) async throws -> [ItemSummary]
    /// The layer's `[west, south, east, north]` from the portal's TileJSON; nil when unknown.
    func layerBounds(dataLayerId: String, layerKey: String) async throws -> [Double]?
    /// Choose an area on this phone (`POST .../offline-requests`).
    func requestOfflineArea(collectionId: String, name: String, bbox: [Double], maxZoom: Int, basemapIds: [String],
                            refresh: Bool) async throws -> OfflineAreaWithPackage
}

extension DownloadAPI {
    /// A source with no fingerprint to give (test doubles do not need to answer): the layer then reads as having none.
    func layerHeadWithAccess(dataLayerId: String, layerKey: String) async throws -> LayerHead {
        try await layerHeadVersion(dataLayerId: dataLayerId, layerKey: layerKey)
    }
    func layerDeltaWithAccess(dataLayerId: String, layerKey: String, since: Int64, limit: Int?, after: String?, bbox: Box?) async throws -> LayerDeltaResponse {
        try await layerDelta(dataLayerId: dataLayerId, layerKey: layerKey, since: since, limit: limit, after: after, bbox: bbox)
    }

    /// A source with no rule lists to give (test doubles do not need to answer).
    func ruleLists(dataLayerId: String, layerKey: String?) async throws -> RuleListsAnswer { RuleListsAnswer(lists: [:], timeZone: nil) }

    /// A source that cannot build an area for the phone refuses (test doubles do not need to answer).
    func requestOfflineArea(collectionId: String, name: String, bbox: [Double], maxZoom: Int, basemapIds: [String],
                            refresh: Bool) async throws -> OfflineAreaWithPackage {
        throw PortalError.server(status: 0, message: "Not supported")
    }
}

extension DownloadAPI {
    func fieldAccess(collectionId: String) async -> CollectionFieldAccess? { nil }
}

extension DownloadAPI {
    /// A source that cannot say leaves the map unframed (test doubles do not need to answer).
    func layerBounds(dataLayerId: String, layerKey: String) async throws -> [Double]? { nil }
}

extension DownloadAPI {
    /// A portal that cannot list its library offers no picker.
    func listBasemaps(limit: Int) async throws -> [ItemSummary] { [] }
}

/// Live status for the screen while the download runs.
struct DownloadProgress: Equatable {
    enum Phase: Equatable { case resolving, features, forms, picklists, packages, done }
    var phase: Phase = .resolving
    var detail = ""
    var layers = 0
    var features = 0
    var forms = 0
    var packageBytes: Int64 = 0
    var packageTotal: Int64?
    var shortfalls: [String] = []
    /// Labels of the layers whose features were limited to the offline areas because the layer is large.
    var limitedLayers: [String] = []
    /// Map files this run did not download because the phone already held them (shared with another collection).
    var reusedMaps = 0
    /// Map files this run handled (downloaded or reused), so the screen can tell all-reused from some-reused.
    var mapsTotal = 0
}

/// Take a data_collection offline: resolve its map's editable layers, cache their
/// features and schemas, fetch bound forms and the pick lists they use. Mirrors
/// Android's OfflineDownloader (and `downloadDeployment` in the web client).
///
/// A layer with a stored cursor is refreshed with `GET .../delta` (paged, the engine's
/// `sync.deltaNext` deciding each step); a first pull, an unknown or broken cursor, or a cache
/// that does not cover what is wanted now is pulled in full. A layer is cached whole, except that
/// a layer with more than `DownloadRules.limitToAreasAbove` features is pulled only inside the box
/// around the collection's offline areas. Every ready basemap package is downloaded under `supportDir/packages`.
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
    private let deltaNext: (JSONValue) async throws -> JSONValue
    /// `FieldDatabase.supportDirectory()`. Package paths are stored relative to it, because the app container's
    /// path changes when the app is updated.
    private let supportDir: URL
    private let clock: () -> Date
    /// Set by a delta of one of the collection's own layers that found the server's access fingerprint different from the
    /// stored one; the caller reads and clears it (see `accessCheck`). Downloads run one at a time.
    private var deltaNeedsCheck = false
    /// Keeps the pictures the collection's forms show; nil where the host has none. Never fails a download.
    private let pictures: PictureKeeper?

    /// Page size for the keyset-paged full GeoJSON pull.
    static let fullPageLimit = 5_000

    init(api: DownloadAPI, db: FieldDatabase, supportDir: URL,
         schemaHash: @escaping (JSONValue) async throws -> String,
         deltaNext: @escaping (JSONValue) async throws -> JSONValue,
         clock: @escaping () -> Date = Date.init, pictures: PictureKeeper? = nil) {
        self.api = api
        self.db = db
        self.supportDir = supportDir
        self.deltaNext = deltaNext
        self.schemaHash = schemaHash
        self.clock = clock
        self.pictures = pictures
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
    /// `schemasOnly` is live capture's provisioning: the layers, forms and pick lists a capture needs, and no records or
    /// basemap packages. The collection is stored as not downloaded, so it is still drawn live from the portal.
    func download(_ collection: ItemSummary, scope: AccountScope, schemasOnly: Bool = false, clipBox: Box? = nil,
                  onProgress: @escaping (DownloadProgress) -> Void) async throws -> DownloadProgress {
        var progress = DownloadProgress()
        func report(_ change: (inout DownloadProgress) -> Void) { change(&progress); onProgress(progress) }
        var shortfalls: [String] = []
        func shortfall(_ text: String) { shortfalls.append(text); report { $0.shortfalls = shortfalls } }

        guard let data = collection.data else { throw DownloadError.noData(collection.id) }
        // A form-first collection has no map: its layers are its targets.
        let mapId = data["mapId"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
        if mapId == nil && collection.targets.isEmpty { throw DownloadError.noMap }

        let stored = try await db.collection(id: collection.id)
        if let stored, !scope.ownsCollection(stored) {
            // Another account's copy: its rows were read with that account's access. Start from nothing.
            try await db.deleteFeatures(collectionId: collection.id)
            try await db.deleteLayers(collectionId: collection.id)
            try await db.deleteForm(id: PickSources.key(collection.id))
            try await db.deleteForm(id: PickSources.choicesKey(collection.id))
            try await db.deleteForms(withPrefix: AccessCheck.prefix(collection.id))
        }
        let own = stored.map(scope.ownsCollection) ?? false
        var priorLayers: [LayerRecord] = []
        if own { priorLayers = try await db.layers(collectionId: collection.id) }
        // A refresh keeps the previous stamp until this run finishes: a refresh that fails
        // part way must not make the data on the device read as never downloaded.
        let priorDownloadedAt = own ? stored?.downloadedAt : nil
        let envelope = DownloadRules.offlineAreaEnvelope(data)

        let map = try await mapId.asyncMap { try await api.getItem(id: $0) }
        var featureCounts: [String: Int64] = [:]
        // Keep prior syncVersion cursors (and the box each is good for) across the layer replace,
        // so a refresh can delta instead of pulling every feature again.
        let priorByKey = Dictionary(priorLayers.map { ("\($0.dataLayerId):\($0.layerKey)", $0) }, uniquingKeysWith: { a, _ in a })
        var alongside: [FormRecord] = []
        let layers: [LayerRecord] = try await resolveLayers(collection: collection, map: map, prior: priorLayers,
                                                            shortfalls: &shortfalls, featureCounts: &featureCounts,
                                                            alongside: &alongside, scope: scope).map { layer in
            guard let p = priorByKey["\(layer.dataLayerId):\(layer.layerKey)"], p.syncVersion != nil else { return layer }
            var kept = layer
            kept.syncVersion = p.syncVersion
            kept.syncBboxJson = p.syncBboxJson
            kept.syncClipFingerprint = p.syncClipFingerprint
            return kept
        }
        if !shortfalls.isEmpty { report { $0.shortfalls = shortfalls } }

        func record(downloadedAt: String?) -> CollectionRecord {
            CollectionRecord(id: collection.id, title: collection.title, mapId: mapId ?? "", dataJson: data.jsonString,
                             downloadedAt: downloadedAt, ownerUserId: scope.userId, portal: scope.portal)
        }
        try await db.upsert(record(downloadedAt: priorDownloadedAt))
        try await db.replaceLayers(collectionId: collection.id, with: layers, alongside: alongside)
        report { $0.phase = .features; $0.layers = layers.count }

        let runStamp = DownloadRules.stamp(clock())
        var featureCount = 0
        var layersPulled = 0
        var layersAfter = layers
        var limited: [String] = []
        for (index, layer) in (schemasOnly ? [] : layers).enumerated() {
            report { $0.detail = layer.label }
            do {
                let count = featureCounts["\(layer.dataLayerId):\(layer.layerKey)"]
                // What a full pull would fetch now, and what the cache holds. A delta keeps the box the
                // cache was pulled for; when that box misses part of what is wanted now (the areas moved,
                // or the layer is no longer limited), pull in full. No count this run (its item could not
                // be read) keeps the box the cache already has, rather than pulling a large layer whole.
                let have = DownloadRules.decodeBox(layer.syncBboxJson)
                // A table has no place, so a box cannot limit it: it comes whole (a related table must, or a parent inside
                // the areas would show none of its records).
                let want = DownloadRules.wantBox(hasGeometry: layer.geometryType != nil, featureCount: count, have: have, envelope: envelope, clip: clipBox)
                var pulled: (LayerRecord, Int)
                var checkPending = false
                if let cursor = layer.syncVersion, DownloadRules.covers(have: have, want: want) {
                    do {
                        deltaNeedsCheck = false
                        pulled = try await pullLayerDelta(collectionId: collection.id, layer: layer, sinceStart: cursor, cachedAt: runStamp, bbox: have, access: true, ownLayer: true)
                        if deltaNeedsCheck {
                            // Read under another access than the server's now: after the updates, the layer is read whole once
                            // more and what that read does not return goes (resumable, and only when complete).
                            checkPending = true
                            pulled.0 = try await accessCheck(collectionId: collection.id, layer: pulled.0, bbox: have, runStamp: runStamp)
                        }
                    } catch {
                        // A corrupt or unknown cursor, or an older server: fall back to a full pull once and
                        // re-seed. A transient failure is not one of those and stays a shortfall.
                        try Task.checkCancellation()
                        guard DownloadRules.shouldFallbackToFull(error) else { throw error }
                        pulled = try await pullFullAndSeed(collectionId: collection.id, layer: layer, runStamp: runStamp, bbox: want, access: true)
                    }
                } else {
                    pulled = try await pullFullAndSeed(collectionId: collection.id, layer: layer, runStamp: runStamp, bbox: want, access: true)
                }
                // No check pending (a full read just seeded it, or the access is unchanged): an old unfinished one is stale.
                if !checkPending { try? await AccessCheck.clear(db: db, collectionId: collection.id, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey) }
                let (updated, written) = pulled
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
                if DownloadRules.noLongerReadable(error) {
                    // Not allowed, or gone: the rows were read under access the person no longer has, so they go.
                    // Records not yet sent stay in the Outbox and say why they cannot be sent.
                    try await db.deleteFeatures(collectionId: collection.id, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey)
                    try? await AccessCheck.clear(db: db, collectionId: collection.id, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey)
                    var cleared = layer
                    cleared.syncVersion = nil
                    cleared.syncBboxJson = nil
                    cleared.syncClipFingerprint = nil
                    try await db.upsert(cleared)
                    layersAfter[index] = cleared
                    shortfall("\(layer.label): no longer available to you, so its records were removed from this phone")
                } else {
                    shortfall("\(layer.label): \(AppModel.describe(error))")
                }
            }
        }

        // Bound forms.
        report { $0.phase = .forms }
        var formCount = 0
        var pickListIds: [String] = []
        var pictureAddresses: [String] = []
        var formFailed = false
        var wantedPicks: [PickSources.Wanted] = []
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
                for w in PickSources.wanted(schema["questions"]) where !wantedPicks.contains(w) { wantedPicks.append(w) }
                for a in PictureRefs.fromQuestions(schema["questions"]) where !pictureAddresses.contains(a) { pictureAddresses.append(a) }
                formCount += 1
                report { $0.forms = formCount }
            } catch {
                try Task.checkCancellation()
                formFailed = true
                shortfall("form \(formId.prefix(8)): \(AppModel.describe(error))")
            }
        }

        // Pick lists, kept in the form table under a prefixed key.
        report { $0.phase = .picklists }
        for listId in pickListIds {
            do {
                let list = try await api.getItem(id: listId)
                guard let listData = list.data else { throw DownloadError.noData(listId) }
                try await db.upsert(FormRecord(id: PickListRefs.key(scope, listId), schemaJson: listData.jsonString,
                                               requiredEngineVersion: nil, cachedAt: cachedAt))
            } catch {
                try Task.checkCancellation()
                shortfall("pick list \(listId.prefix(8)): \(AppModel.describe(error))")
            }
        }

        // The layers its pick questions choose from, kept with the collection (a provisioning run keeps no features, so none).
        var pickSources: [PickSources.Source] = []
        if !schemasOnly {
            pickSources = try await pullPickSources(collectionId: collection.id, own: own, wanted: formFailed ? nil : wantedPicks,
                                                    layersAfter: layersAfter, runStamp: runStamp, shortfall: shortfall)
        }

        // The pick lists the layers' calculation and check rules read, so a save with no signal still fills. A layer
        // the portal could not answer for keeps the lists it had.
        await DeviceRules.downloadLists(db: db, api: api, collectionId: collection.id, layers: layersAfter) { label in
            shortfall("rule lists \(label)")
        }

        // The forms' pictures: bounded in time and number, and a picture that does not arrive is a later fetch, not a shortfall.
        try Task.checkCancellation()
        // Only when every form was read: a form that failed keeps its old stored copy, and the pictures of that copy stay listed.
        // A live-capture provisioning run (schemas only) keeps none: the collection is drawn from the portal and gets no entry.
        if !formFailed && !schemasOnly { await pictures?.keep(collectionId: collection.id, addresses: pictureAddresses) }

        // Prepared basemap packages: every ready area.
        report { $0.phase = .packages }
        var areas: [OfflineAreaWithPackage] = []
        do {
            areas = (schemasOnly || mapId == nil) ? [] : try await api.listOfflineAreas(collectionId: collection.id).areas
        } catch {
            // Same as any other step: a shortfall, not the end of the run. Packages already on the device stay.
            try Task.checkCancellation()
            shortfall("basemap areas: \(AppModel.describe(error))")
        }
        let storedPackages = Dictionary(try await db.packages(collectionId: collection.id).map { ($0.areaId, $0) }, uniquingKeysWith: { a, _ in a })
        for entry in areas {
            guard let current = entry.current, current.status == "ready" else { continue }
            // A package id names one build of the area. The same id with its file in place is the file we
            // already have, so a feature refresh does not pull hundreds of MB again.
            if DownloadRules.isPackageCurrent(storedPackages[entry.area.id], packageId: current.id, supportDir: supportDir) { continue }
            report { $0.detail = entry.area.name; $0.packageBytes = 0; $0.packageTotal = current.sizeBytes }
            do {
                let reused = try await fetchAndRecordPackage(collectionId: collection.id, entry: entry, current: current, downloadedAt: cachedAt) { received, total in
                    report { $0.packageBytes = received; $0.packageTotal = total ?? current.sizeBytes }
                }
                report { $0.mapsTotal += 1; if reused { $0.reusedMaps += 1 } }
            } catch {
                try Task.checkCancellation()
                shortfall("package \(entry.area.name): \(AppModel.describe(error))")
            }
        }

        let fetchedAny = !schemasOnly && (layers.isEmpty || layersPulled > 0)
        try await db.upsert(record(downloadedAt: fetchedAny ? runStamp : priorDownloadedAt))
        // Features of layers the map no longer has cannot be opened from this collection.
        if fetchedAny {
            for gone in DownloadRules.layersToPrune(cached: try await db.cachedLayers(collectionId: collection.id), current: layers + PickSources.asLayers(collectionId: collection.id, sources: pickSources)) {
                try await db.deleteFeatures(collectionId: collection.id, dataLayerId: gone.dataLayerId, layerKey: gone.layerKey)
            }
        }
        report { $0.phase = .done; $0.detail = "" }
        return progress
    }

    /// Keep, with the collection, the layers its forms' pick questions choose from, so the question works with no signal. They are
    /// read with the signed-in person's own access (only what they may read ever reaches the phone), whole, a delta from the
    /// kept cursor on a refresh, and with no collection header (they are not the collection's own layers). A layer too big for a
    /// phone is not kept (it is searched on the portal when there is a signal) and the run says so. Returns the sources now
    /// kept, which the prune step must not delete. Mirrors Android's `pullPickSources`.
    private func pullPickSources(collectionId: String, own: Bool, wanted: [PickSources.Wanted]?, layersAfter: [LayerRecord],
                                 runStamp: String, shortfall: (String) -> Void) async throws -> [PickSources.Source] {
        let prior = own ? await PickSources.load(db: db, collectionId: collectionId) : []
        // Forms unknown this time: carry on with what was kept.
        guard let wanted else { return prior }
        var kept: [PickSources.Source] = []
        var choices = await PickSources.loadChoices(db: db, collectionId: collectionId)
        var skipped: [PickSources.Skipped] = []
        for w in wanted {
            // The collection's own layers are read through the collection already.
            if layersAfter.contains(where: { $0.dataLayerId == w.dataLayerId && (w.layerKey == nil || $0.layerKey == w.layerKey) }) { continue }
            let before = prior.first { $0.dataLayerId == w.dataLayerId && (w.layerKey == nil || $0.layerKey == w.layerKey) }
            var seenKey: String? = w.layerKey
            var seenLabel: String? = before.flatMap { $0.label.isEmpty ? nil : $0.label }
            do {
                let item: ItemSummary
                do {
                    item = try await api.getItem(id: w.dataLayerId)
                } catch {
                    if Task.isCancelled { throw CancellationError() }
                    // The item lookup carries no code of its own (it must not tell "no such item" from "not yours"). A refusal
                    // there asks the layer read of the kept sublayer, which does: only its code removes the rows.
                    var refused = false
                    switch error as? PortalError {
                    case .auth(let status, _, _)?: refused = status == 403
                    case .notFound?: refused = true
                    default: break
                    }
                    if refused, let key = before?.layerKey ?? w.layerKey {
                        do { _ = try await api.layerDeltaWithAccess(dataLayerId: w.dataLayerId, layerKey: key, since: 0, limit: 1, after: nil, bbox: nil) }
                        catch {
                            if Task.isCancelled { throw CancellationError() }
                            if DownloadRules.noLongerReadable(error) { throw error }
                        }
                    }
                    throw error
                }
                let subs = item.data.flatMap { $0["version"]?.intValue == 3 ? $0["layers"]?.arrayValue : nil }
                let sub: JSONValue? = w.layerKey != nil
                    ? subs?.first { $0["id"]?.stringValue == w.layerKey }
                    : (subs?.first { $0["geometryType"]?.stringValue != nil } ?? subs?.first)
                guard let sub, let subId = sub["id"]?.stringValue else {
                    shortfall("pick source \(w.dataLayerId.prefix(8)): layer not found")
                    continue
                }
                let label = sub["label"]?.stringValue ?? subId
                seenKey = subId
                seenLabel = label
                let allowed = choices.allowed.contains(PickSources.layerId(w.dataLayerId, subId))
                let count = sub["featureCount"]?.doubleValue.flatMap { $0.isFinite && $0 >= 0 ? Int64($0) : nil }
                if !allowed, let count, count > PickSources.largeFeatures {
                    // Too big to keep unless the person says so: no rows (an older copy is dropped by the prune step).
                    skipped.append(PickSources.Skipped(dataLayerId: w.dataLayerId, layerKey: subId, label: label, featureCount: count))
                    continue
                }
                var src = before ?? PickSources.Source(dataLayerId: w.dataLayerId, layerKey: subId)
                src.label = label
                src.fieldsJson = (sub["fields"] ?? .array([])).jsonString
                let layer = src.asLayer(collectionId: collectionId)
                let limit: Int? = allowed ? nil : Int(PickSources.largeFeatures)
                let pulled: (LayerRecord, Int)
                if let have = layer.syncVersion {
                    do {
                        pulled = try await pullLayerDelta(collectionId: collectionId, layer: layer, sinceStart: have, cachedAt: runStamp, bbox: nil, access: true)
                    } catch {
                        try Task.checkCancellation()
                        guard DownloadRules.shouldFallbackToFull(error) else { throw error }
                        pulled = try await pullFullAndSeed(collectionId: collectionId, layer: layer, runStamp: runStamp, bbox: nil, withCollection: false, maxRows: limit)
                    }
                } else {
                    pulled = try await pullFullAndSeed(collectionId: collectionId, layer: layer, runStamp: runStamp, bbox: nil, withCollection: false, maxRows: limit)
                }
                // A layer that grew past the limit since the last read goes too.
                let held = (try? await db.featureCount(collectionId: collectionId, dataLayerId: w.dataLayerId, layerKey: subId)) ?? 0
                if let limit, held > limit {
                    try await db.deleteFeatures(collectionId: collectionId, dataLayerId: w.dataLayerId, layerKey: subId)
                    throw TooLargeToKeep(atLeast: held)
                }
                src.syncVersion = pulled.0.syncVersion
                src.syncBboxJson = nil
                src.syncClipFingerprint = pulled.0.syncClipFingerprint
                src.featureCount = Int64(held)
                kept.append(src)
            } catch {
                try Task.checkCancellation()
                let dropKey = seenKey ?? before?.layerKey
                if let big = error as? TooLargeToKeep {
                    // Counted while reading: too big to keep, and nothing of it left (the older copy is gone too).
                    if let dropKey {
                        skipped.append(PickSources.Skipped(dataLayerId: w.dataLayerId, layerKey: dropKey, label: seenLabel ?? String(w.dataLayerId.prefix(8)), featureCount: Int64(big.atLeast)))
                    }
                } else if DownloadRules.noLongerReadable(error) {
                    // Unshared, access removed, or deleted: the rows go now (they were read under access the person no longer has).
                    if let dropKey { try await db.deleteFeatures(collectionId: collectionId, dataLayerId: w.dataLayerId, layerKey: dropKey) }
                    shortfall("pick source \(w.dataLayerId.prefix(8)): no longer available to you")
                } else {
                    // No signal, or the server failed: what was kept stays as it was.
                    shortfall("pick source \(w.dataLayerId.prefix(8)): \(AppModel.describe(error))")
                    if let before { kept.append(before) }
                }
            }
        }
        // What was left out is said on the collection page, with the choice to keep it anyway (and to undo that).
        choices.skipped = skipped
        try await PickSources.saveChoices(db: db, collectionId: collectionId, choices: choices, now: runStamp)
        try await db.upsert(PickSources.record(collectionId: collectionId, sources: kept, now: runStamp))
        return kept
    }

    /// Download or update one area's package. Throws `DownloadError.noMap` when the portal has no ready
    /// build to fetch.
    @discardableResult
    func downloadPackage(collectionId: String, entry: OfflineAreaWithPackage,
                         onBytes: @escaping (Int64, Int64?) -> Void) async throws -> Bool {
        guard let current = entry.current, current.status == "ready" else { throw DownloadError.noMap }
        return try await fetchAndRecordPackage(collectionId: collectionId, entry: entry, current: current,
                                        downloadedAt: DownloadRules.stamp(clock()), onBytes: onBytes)
    }

    /// Save an area the person chose on this phone: ask the portal to build the streets map and the `basemapIds`
    /// imagery for `bbox`, wait until they are ready (`onPreparing` fires meanwhile), then download every file. Records
    /// are not touched here; the caller downloads the collection first so the data and the map arrive as one step.
    /// Throws a `DownloadFailure` when the portal no longer lists the area, a map cannot be built, or it is still not
    /// ready after `waitSeconds`.
    func downloadPersonalArea(collectionId: String, name: String, bbox: [Double], maxZoom: Int, basemapIds: [String],
                              imageryName: String, refresh: Bool = false, waitSeconds: Double = 6 * 3600, pollSeconds: Double = 3,
                              onPreparing: @escaping () -> Void, onBytes: @escaping (Int64, Int64?) -> Void,
                              onMap: @escaping (_ reused: Bool) -> Void = { _ in },
                              onPrepared: @escaping (_ percent: Int?, _ etaSeconds: Int?) -> Void = { _, _ in },
                              onImageryFailed: @escaping (_ reason: String?) -> Void = { _ in }) async throws -> Int {
        onPreparing()
        let requested = try await api.requestOfflineArea(collectionId: collectionId, name: name, bbox: bbox, maxZoom: maxZoom,
                                                         basemapIds: basemapIds, refresh: refresh)
        let areaId = requested.area.id
        var rows = [requested].withExtras(fallbackName: imageryName)
        var waited = 0.0
        var polls = 0
        var eta = BuildEta()
        loop: while true {
            switch PersonalAreaBuild.lenient(rows, rebuilding: refresh) {
            case .ready:
                // An imagery map the portal could not build does not stop the streets map: leave it out and say so.
                let failed = PersonalAreaBuild.failedImagery(rows)
                if let first = failed.first {
                    onImageryFailed(first.lastFailure?.error ?? "")
                    rows = rows.filter { row in !failed.contains(where: { $0 == row }) }
                }
                break loop
            case .missing: throw DownloadFailure(code: .areaGone)
            case .failed(let reason): throw DownloadFailure(code: .mapFailed, detail: reason)
            case .waiting:
                if waited >= waitSeconds { throw DownloadFailure(code: .mapNotReady) }
                // A large imagery area can take an hour to build, so wait long and ask less often as time passes.
                let every = pollSeconds * Double(min(1 + polls / 10, 5))
                polls += 1
                try await Task.sleep(nanoseconds: UInt64(every * 1_000_000_000))
                waited += every
                onPreparing()
                let listed = try await retrying { try await api.listOfflineAreas(collectionId: collectionId).areas }
                rows = listed.filter { $0.area.id == areaId }.withExtras(fallbackName: imageryName)
                let build = PersonalAreaBuild.progress(rows)
                onPrepared(build?.percent, eta.update(build, elapsed: waited))
            }
        }
        // One bar across every map in the area, not one per file.
        let grandTotal = rows.reduce(Int64(0)) { $0 + ($1.current?.sizeBytes ?? 0) }
        var finishedBytes: Int64 = 0
        for row in rows {
            let before = finishedBytes
            onMap(try await downloadPackage(collectionId: collectionId, entry: row, onBytes: { received, total in
                if grandTotal > 0 { onBytes(before + received, grandTotal) } else { onBytes(received, total) }
            }))
            finishedBytes += row.current?.sizeBytes ?? 0
        }
        // Imagery tiles the portal had to leave blank, so the sheet can say so.
        return rows.reduce(0) { $0 + ($1.current?.skippedTiles ?? 0) }
    }

    /// Fetch one area's package into `packageDir` and record it. The file arrives under a temporary name and
    /// replaces the previous one only once whole.
    private func fetchAndRecordPackage(collectionId: String, entry: OfflineAreaWithPackage, current: OfflinePackageSummary,
                                       downloadedAt: String, onBytes: @escaping (Int64, Int64?) -> Void) async throws -> Bool {
        func safe(_ s: String) -> String { s.replacingOccurrences(of: "/", with: "_") }
        let relativeDir = "packages/" + safe(collectionId)
        let dir = supportDir.appendingPathComponent(relativeDir, isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let area = entry.area
        let before = (try await db.packages(collectionId: collectionId)).first { $0.areaId == area.id }
        // Another collection on this phone may already hold this map for these bounds: reuse it, never download twice.
        // The package's own box and zooms, not the area's: imagery is built deeper than streets.
        // Never swap this area's own newer file for an older one from elsewhere.
        // A package with no box or zoom range reported cannot be matched safely, so it is downloaded.
        var found: OfflinePackageRecord?
        if let box = current.bbox, let lo = current.minZoom, let hi = current.maxZoom {
            found = try await SharedPackages.findReusable(db: db, supportDir: supportDir, collectionId: collectionId, areaId: area.id,
                                                          bbox: box, minZoom: lo, maxZoom: hi)
        }
        if let reusable = found, before == nil || before!.downloadedAt < reusable.downloadedAt {
            // Reusing does not make the tiles newer: keep the original stamp so the 90 day rule counts from the download.
            try await db.upsert(OfflinePackageRecord(collectionId: collectionId, areaId: area.id, packageId: current.id, areaName: area.name,
                                                     filePath: reusable.filePath, sizeBytes: reusable.sizeBytes, downloadedAt: reusable.downloadedAt))
            if let before, before.filePath != reusable.filePath {
                try await SharedPackages.releaseIfUnused(db: db, supportDir: supportDir, filePath: before.filePath)
            }
            try await rememberArea(area, collectionId: collectionId)
            return true
        }
        // The package id is in the name: a file another collection shares is never overwritten by this area's refresh.
        let name = safe(area.id) + "." + safe(current.id) + ".pmtiles"
        let target = dir.appendingPathComponent(name)
        let part = dir.appendingPathComponent(name + ".part")
        try await api.downloadOfflinePackage(collectionId: collectionId, packageId: current.id, to: part, onProgress: onBytes)
        if FileManager.default.fileExists(atPath: target.path) {
            _ = try FileManager.default.replaceItemAt(target, withItemAt: part)
        } else {
            try FileManager.default.moveItem(at: part, to: target)
        }
        let size = (try? FileManager.default.attributesOfItem(atPath: target.path)[.size] as? Int64) ?? 0
        let row = OfflinePackageRecord(collectionId: collectionId, areaId: area.id, packageId: current.id, areaName: area.name,
                                       filePath: relativeDir + "/" + name, sizeBytes: size, downloadedAt: downloadedAt)
        try await db.upsert(row)
        if let before, before.filePath != row.filePath {
            try await SharedPackages.releaseIfUnused(db: db, supportDir: supportDir, filePath: before.filePath)
        }
        // A bigger file makes smaller ones on this phone redundant: point them at it and free the space.
        // A file the server finished with blank tiles must not stand in for a complete one.
        if (current.skippedTiles ?? 0) == 0 { try await SharedPackages.mergeSmallerInto(db: db, supportDir: supportDir, fresh: row) }
        try await rememberArea(entry.area, collectionId: collectionId)
        return false
    }

    /// Put the area's box and zoom range into the collection's stored data when it is not there. The map reads where a
    /// package applies from that data, and only a whole-collection download refreshes it, so an area downloaded alone
    /// (or added on the portal since) would otherwise have a file the map cannot place.
    private func rememberArea(_ area: OfflineArea, collectionId: String) async throws {
        guard var record = try await db.collection(id: collectionId),
              case .object(var data)? = JSONValue.parse(record.dataJson) else { return }
        let id = OfflinePackageKeys.areaOf(area.id)
        var areas = data["offlineAreas"]?.arrayValue ?? []
        if areas.contains(where: { $0["id"]?.stringValue == id && ($0["bbox"]?.arrayValue?.count ?? 0) == 4 }) { return }
        areas.removeAll { $0["id"]?.stringValue == id }
        areas.append(.object([
            "id": .string(id), "name": .string(area.name), "bbox": .array(area.bbox.map { .number($0) }),
            "minZoom": .number(Double(area.minZoom)), "maxZoom": .number(Double(area.maxZoom)),
        ]))
        data["offlineAreas"] = .array(areas)
        record.dataJson = JSONValue.object(data).jsonString
        try await db.upsert(record)
    }

    /// Walk `GET .../delta` pages until `truncated` clears, applying each page (upserts and deletes in one
    /// transaction). Each truncated page names its last row in `nextSince` / `nextAfter`; the engine's
    /// `sync.deltaNext` decides the next request, so a write batch larger than a page arrives whole. Stopping
    /// early stores the last version applied completely, never a cursor past rows not yet applied.
    private func pullLayerDelta(collectionId: String, layer: LayerRecord, sinceStart: Int64, cachedAt: String, bbox: Box?, access: Bool = false,
                                ownLayer: Bool = false) async throws -> (LayerRecord, Int) {
        var since = sinceStart
        var after: String?
        var applied = 0
        var safeCursor = sinceStart
        func number(_ v: JSONValue?) throws -> Int64 {
            guard let d = v?.doubleValue, let n = Int64(exactly: d) else { throw FieldEngineError.badEnvelope("sync.deltaNext: missing cursor") }
            return n
        }
        for _ in 0..<100 {
            let body = access
                ? try await api.layerDeltaWithAccess(dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, since: since,
                                                     limit: LayerDeltaApply.pageLimit, after: after, bbox: bbox)
                : try await api.layerDelta(dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, since: since,
                                           limit: LayerDeltaApply.pageLimit, after: after, bbox: bbox)
            // A table under an area-limited share: parents entering or leaving the area (or an edited share
            // area) change no row of it, so a delta cannot show them. The server says which parents are
            // visible; when that is not what this copy was pulled for, pull the table whole.
            if access {
                // A layer read by the person's own access: a missing or different fingerprint means rows may have left their reach.
                // One of the collection's own layers on a server that sends no access fingerprint: judged by the clip one, as before.
                let stalled = ownLayer && body.accessFingerprint == nil
                    ? DownloadRules.clipChanged(storedFingerprint: layer.syncClipFingerprint, serverFingerprint: body.clipFingerprint)
                    : DownloadRules.accessChanged(storedFingerprint: layer.syncClipFingerprint, serverFingerprint: body.accessFingerprint)
                // The changes themselves are valid under the access the person has now, so they are applied as usual: a crew on
                // a weak signal keeps getting its colleagues' edits while the layer's check (a whole read) is still to do.
                if stalled { if ownLayer { deltaNeedsCheck = true } else { throw DeltaStalled() } }
            } else if DownloadRules.clipChanged(storedFingerprint: layer.syncClipFingerprint, serverFingerprint: body.clipFingerprint) { throw DeltaStalled() }
            let result = LayerDeltaApply.apply(body.changes, collectionId: collectionId, dataLayerId: layer.dataLayerId,
                                               layerKey: layer.layerKey, cachedAt: cachedAt)
            try await db.applyDelta(upserts: result.upserts, deletes: result.deletes, collectionId: collectionId,
                                    dataLayerId: layer.dataLayerId, layerKey: layer.layerKey)
            applied += result.upserts.count + result.deletes.count

            // The step reads only the page flags and its last row.
            var page: [String: JSONValue] = ["syncVersion": .number(Double(body.syncVersion)), "truncated": .bool(body.truncated)]
            if let n = body.nextSince { page["nextSince"] = .number(Double(n)) }
            if let a = body.nextAfter { page["nextAfter"] = .string(a) }
            page["changes"] = .array(body.changes.last.map {
                [.object(["observationId": .string($0.observationId), "entity": .string($0.entity),
                          "kind": .string($0.kind), "syncVersion": .number(Double($0.syncVersion))])]
            } ?? [])
            let step = try await deltaNext(.object(["page": .object(page), "since": .number(Double(since))]))
            switch step["kind"]?.stringValue {
            case "done":
                var updated = layer
                updated.syncVersion = try number(step["cursor"])
                return (updated, applied)
            case "stalled":
                throw DeltaStalled()
            default:
                safeCursor = try number(step["safeCursor"])
                since = try number(step["since"])
                after = step["after"]?.stringValue
            }
        }
        var updated = layer
        updated.syncVersion = safeCursor
        return (updated, applied)
    }

    /// The check of a layer whose rows were read under another access than the server's now. A delta only reports rows that
    /// changed, so a row that left the person's reach is never reported; reading the layer whole is the only way to know.
    /// The server's fingerprint is taken BEFORE the read (never after: a change during the read must show next time). The read
    /// keeps where it got to (see `AccessCheck`), so a cut-off connection resumes at the next page, and rows are removed only
    /// once every page has arrived. Nothing here touches records not yet sent: those live in the queue. Returns the layer with
    /// the fingerprint stored once the read is complete; unchanged when the server gives none.
    private func accessCheck(collectionId: String, layer: LayerRecord, bbox: Box?, runStamp: String) async throws -> LayerRecord {
        var state = await AccessCheck.load(db: db, collectionId: collectionId, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey)
        if state == nil {
            let head = try await seedCursor(layer, access: true)
            guard let head, let fingerprint = head.accessFingerprint else { return layer }
            let fresh = AccessCheck(fingerprint: fingerprint, stamp: DownloadRules.fullPullStamp(now: clock(), runStamp: runStamp),
                                    cursor: nil, at: nil, version: head.syncVersion)
            try await AccessCheck.save(db: db, collectionId: collectionId, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, check: fresh, now: runStamp)
            state = fresh
        }
        guard var check = state else { return layer }
        var cursor = check.cursor
        var at = check.at
        var seen = Set<String>()
        do {
            while true {
                let data = try await api.getLayerGeoJson(dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, bbox: bbox,
                                                         limit: Self.fullPageLimit, cursor: cursor, at: at, dataCollectionId: collectionId)
                guard let body = try? JSONDecoder().decode(JSONValue.self, from: data) else {
                    throw PortalError.server(status: 200, message: String(format: String(localized: "msg_unexpected_answer"), "layer features"))
                }
                let rows: [FeatureRecord] = (body["features"]?.arrayValue ?? []).map { f in
                    let id = f["properties"]?["_global_id"]?.stringValue ?? f["id"]?.stringValue ?? DownloadRules.stableId(f)
                    return FeatureRecord(collectionId: collectionId, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey,
                                         globalId: id, featureJson: f.jsonString, cachedAt: check.stamp)
                }
                if !rows.isEmpty { try await db.insertFeatures(rows) }
                if at == nil { at = body["asOf"]?.stringValue }
                // A repeated cursor would loop forever; treat it as the end.
                guard let next = body["nextCursor"]?.stringValue, seen.insert(next).inserted else { break }
                cursor = next
                check.cursor = cursor
                check.at = at
                try await AccessCheck.save(db: db, collectionId: collectionId, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, check: check, now: runStamp)
            }
        } catch {
            if Task.isCancelled { throw CancellationError() }
            // A read the server will no longer continue (its snapshot is gone) starts again next time; anything else resumes.
            if case .validation? = error as? PortalError {
                try? await AccessCheck.clear(db: db, collectionId: collectionId, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey)
            }
            throw error
        }
        try await db.deleteStaleFeatures(collectionId: collectionId, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, stamp: check.stamp)
        try await AccessCheck.clear(db: db, collectionId: collectionId, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey)
        var updated = layer
        updated.syncClipFingerprint = check.fingerprint
        // The cursor goes back to where the read started, so the next sync replays what changed since.
        if let version = check.version { updated.syncVersion = min(layer.syncVersion ?? version, version) }
        return updated
    }

    /// Full replace plus seed. The head cursor is read FIRST: a write that commits during the
    /// download is then newer than the stored cursor and the next delta delivers it again.
    /// The GeoJSON is walked with keyset paging (`limit`, then `cursor` and `at` pinned to the
    /// first page's `asOf`). Each page is written as it arrives under a stamp of its own, and
    /// rows from before this pull are removed only once every page has arrived, so a pull that
    /// stops part way never leaves the layer empty.
    private func pullFullAndSeed(collectionId: String, layer: LayerRecord, runStamp: String, bbox: Box?, withCollection: Bool = true,
                                 maxRows: Int? = nil, access: Bool? = nil) async throws -> (LayerRecord, Int) {
        let access = access ?? !withCollection
        let head = try await seedCursor(layer, access: access)
        let seeded = head?.syncVersion
        let stamp = DownloadRules.fullPullStamp(now: clock(), runStamp: runStamp)
        var written = 0
        var cursor: String?
        var at: String?
        var seen = Set<String>()
        while true {
            let data = try await api.getLayerGeoJson(dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, bbox: bbox,
                                                     limit: Self.fullPageLimit, cursor: cursor, at: at, dataCollectionId: withCollection ? collectionId : nil)
            guard let body = try? JSONDecoder().decode(JSONValue.self, from: data) else {
                throw PortalError.server(status: 200, message: String(format: String(localized: "msg_unexpected_answer"), "layer features"))
            }
            let rows: [FeatureRecord] = (body["features"]?.arrayValue ?? []).map { f in
                let id = f["properties"]?["_global_id"]?.stringValue ?? f["id"]?.stringValue ?? DownloadRules.stableId(f)
                return FeatureRecord(collectionId: collectionId, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey,
                                     globalId: id, featureJson: f.jsonString, cachedAt: stamp)
            }
            if !rows.isEmpty { try await db.insertFeatures(rows) }
            written += rows.count
            // A pick source that passes the most a phone keeps: what was written is removed and nothing of it stays.
            if let maxRows, written > maxRows {
                try await db.deleteFeatures(collectionId: collectionId, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey)
                throw TooLargeToKeep(atLeast: written)
            }
            if at == nil { at = body["asOf"]?.stringValue }
            // A repeated cursor would loop forever; treat it as the end.
            guard let next = body["nextCursor"]?.stringValue, seen.insert(next).inserted else { break }
            cursor = next
        }
        try await db.deleteStaleFeatures(collectionId: collectionId, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, stamp: stamp)
        var updated = layer
        updated.syncVersion = seeded
        updated.syncBboxJson = DownloadRules.encodeBox(bbox)
        updated.syncClipFingerprint = access ? (head?.accessFingerprint ?? (withCollection ? head?.clipFingerprint : nil)) : head?.clipFingerprint
        return (updated, written)
    }

    /// Nil when the endpoint is unavailable, so the next run pulls in full again.
    private func seedCursor(_ layer: LayerRecord, access: Bool = false) async throws -> LayerHead? {
        do {
            return access ? try await api.layerHeadWithAccess(dataLayerId: layer.dataLayerId, layerKey: layer.layerKey)
                          : try await api.layerHeadVersion(dataLayerId: layer.dataLayerId, layerKey: layer.layerKey)
        }
        catch {
            if Task.isCancelled { throw CancellationError() }
            return nil
        }
    }

    /// The map's editable layers. A data-layer item that could not be fetched this time
    /// (timeout, 5xx, auth) keeps the layer rows the device already has for it, with a
    /// shortfall. Only an item the server says is gone (404) is dropped, and that is reported too.
    ///
    /// What the layers come with (the related-table links, the access answer and the layers' rules) is not written
    /// here: it is handed back in `alongside`, to be saved in the same step as the layers, so an update that stops part
    /// way never leaves new links beside old layers.
    private func resolveLayers(collection: ItemSummary, map: ItemSummary?, prior: [LayerRecord],
                               shortfalls: inout [String], featureCounts: inout [String: Int64],
                               alongside: inout [FormRecord], scope: AccountScope) async throws -> [LayerRecord] {
        // With a map, its data must be readable; without one (form-first) the collection's targets stand in.
        let mapData: JSONValue? = map?.data
        if map != nil && mapData == nil { return [] }
        let bindings = collection.data?["formBindings"]
        struct Ref { let dataLayerId: String; let layerKey: String?; let mapLayerEditable: Bool; var fromTarget = false }
        var refs: [Ref] = []
        var refKeys = Set<String>()
        if map == nil {
            // No map: each target is a layer, editable as far as the layer allows.
            for t in collection.targets where refKeys.insert("\(t.dataLayerId):\(t.layerKey ?? "")").inserted {
                refs.append(Ref(dataLayerId: t.dataLayerId, layerKey: t.layerKey, mapLayerEditable: true, fromTarget: true))
            }
        }
        for ml in mapData?["layers"]?.arrayValue ?? [] {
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
        // The collection's related-table links, kept for the details sheet. An item that could not be read leaves what
        // is stored alone, so a poor link never forgets a relationship.
        if unreachable.isEmpty {
            var links: [RelatedLink] = []
            for item in refs.compactMap({ items[$0.dataLayerId] }).uniqueIds() {
                guard let data = item.data, data["version"]?.intValue == 3, let sublayers = data["layers"]?.arrayValue else { continue }
                links += RelatedLinks.fromDataLayer(dataLayerId: item.id, sublayers: sublayers)
            }
            alongside.append(FormRecord(id: RelatedLinks.key(collection.id), schemaJson: RelatedLinks.encode(links),
                                        requiredEngineVersion: nil, cachedAt: SubmissionRecord.stamp(Date())))
        }
        var out: [LayerRecord] = []
        var seen = Set<String>()
        // Each layer's rules, kept for the device to run its parent links (see LayerRules).
        var layerRules: [String: JSONValue] = [:]
        func layerRecord(item: ItemSummary, sub: JSONValue, subId: String, editable: Bool, ownFormTable: Bool = false) async throws -> LayerRecord {
            let fields = sub["fields"] ?? .array([])
            layerRules[LayerRules.layerKey(item.id, subId)] = sub["rules"]?.arrayValue.map { JSONValue.array($0) } ?? JSONValue.array([])
            if let n = sub["featureCount"]?.doubleValue, n.isFinite, n >= 0 { featureCounts["\(item.id):\(subId)"] = Int64(n) }
            return LayerRecord(
                collectionId: collection.id, dataLayerId: item.id, layerKey: subId,
                label: sub["label"]?.stringValue ?? subId,
                geometryType: sub["geometryType"]?.stringValue,
                fieldsJson: fields.jsonString,
                schemaHash: try await schemaHash(fields),
                editingPolicy: sub["editingPolicy"]?.stringValue ?? "all-rows",
                addable: (sub["editingEnabled"]?.boolValue != false || ownFormTable) && editable,
                boundFormItemId: bindings?[subId]?["formItemId"]?.stringValue,
                syncVersion: nil, syncBboxJson: nil,
                // Only an explicit false refuses attachments; a missing flag means on.
                attachmentsEnabled: sub["attachmentsEnabled"]?.boolValue != false)
        }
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
                // A target with no key and no spatial sublayer is the data layer's first table.
                sub = sublayers.first { $0["geometryType"]?.stringValue != nil } ?? (ref.fromTarget ? sublayers.first : nil)
            }
            guard let sub, let subId = sub["id"]?.stringValue, seen.insert("\(item.id):\(subId)").inserted else { continue }
            // A form's own Submissions table is frozen but takes adds through a collection that targets it (the server allows the same).
            let ownFormTable = ref.fromTarget && (item.tags ?? []).contains("form-paired")
            out.append(try await layerRecord(item: item, sub: sub, subId: subId, editable: ref.mapLayerEditable, ownFormTable: ownFormTable))
        }
        // Related records: the related tables of every layer taken above come too, whole, so a parent's records can be
        // listed and added to offline. They are not on the map and are not offered on their own; a table of a table is
        // followed as far as the links go.
        for item in refs.compactMap({ items[$0.dataLayerId] }).uniqueIds() {
            guard let sublayers = item.data?["layers"]?.arrayValue, item.data?["version"]?.intValue == 3,
                  !unreachable.contains(item.id) else { continue }
            let found = RelatedLinks.fromDataLayer(dataLayerId: item.id, sublayers: sublayers)
            var added = true
            var kept = Set<String>()
            while added {
                added = false
                for link in found where seen.contains("\(item.id):\(link.parentLayerKey)") && kept.insert(link.childLayerKey).inserted {
                    added = true
                    guard seen.insert("\(item.id):\(link.childLayerKey)").inserted,
                          let sub = sublayers.first(where: { $0["id"]?.stringValue == link.childLayerKey }) else { continue }
                    // A related table can be added to only where its parent can: a parent the map shows for reference
                    // only offers no Add on its records either.
                    let parentAddable = out.first { $0.dataLayerId == item.id && $0.layerKey == link.parentLayerKey }?.addable ?? false
                    out.append(try await layerRecord(item: item, sub: sub, subId: link.childLayerKey, editable: parentAddable))
                }
            }
        }
        // What this account may do on each layer through the collection. An answer replaces what was kept; no answer leaves it.
        if let access = await api.fieldAccess(collectionId: collection.id) {
            out = out.map { layer in
                var layer = layer
                if let a = access.entry(dataLayerId: layer.dataLayerId, layerKey: layer.layerKey) { layer.addable = layer.addable && a.canAdd }
                return layer
            }
            alongside.append(FormRecord(id: CollectionFieldAccess.key(collection.id, scope: scope), schemaJson: access.encoded,
                                        requiredEngineVersion: nil, cachedAt: SubmissionRecord.stamp(Date())))
        }
        alongside.append(await LayerRules.record(db: db, collectionId: collection.id, read: layerRules))
        return out
    }
}

private extension Array where Element == ItemSummary {
    /// The items once each, in order.
    func uniqueIds() -> [ItemSummary] {
        var seen = Set<String>()
        return filter { seen.insert($0.id).inserted }
    }
}

extension Optional {
    /// `map` for a transform that suspends.
    func asyncMap<T>(_ transform: (Wrapped) async throws -> T) async rethrows -> T? {
        guard let value = self else { return nil }
        return try await transform(value)
    }
}

/// A pick source read past the most a phone keeps; nothing of it is left behind.
struct TooLargeToKeep: Error { let atLeast: Int }
