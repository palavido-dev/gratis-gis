// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Reads the collection the map shows out of the database (features, layers, packages) and the portal (the web
/// map's layer order and basemap). The portal part is cached under `cacheDir`, so a collection opened once online
/// keeps its order and basemap when the signal drops. Never throws for a missing network: the map falls back to
/// what the database holds. Mirrors Android's `MapRepository`.
final class MapRepository {
    private let db: FieldDatabase
    private let supportDir: URL
    private let cacheDir: URL
    private let scope: () async -> AccountScope?
    private let portal: () -> DownloadAPI?
    private let apiBase: () -> String?

    static let fetchTimeout: TimeInterval = 5
    /// A live map has no saved copy to fall back on, so its map and basemap reads get longer than the quiet 5 seconds.
    static let liveFetchTimeout: TimeInterval = 12
    private static let boundsSample = 2_000

    init(db: FieldDatabase, supportDir: URL, cacheDir: URL, scope: @escaping () async -> AccountScope?, portal: @escaping () -> DownloadAPI?,
         apiBase: @escaping () -> String? = { nil }) {
        self.apiBase = apiBase
        self.db = db
        self.supportDir = supportDir
        self.cacheDir = cacheDir
        self.scope = scope
        self.portal = portal
    }

    /// Whether this account holds the collection on this phone (downloaded, or provisioned for live capture).
    func holdsCollection(_ id: String) async -> Bool {
        guard let account = await scope(), let collection = try? await db.collection(id: id) else { return false }
        return account.ownsCollection(collection)
    }

    /// Whether this phone has a portal to read from (signed in), as opposed to nothing to open a collection with.
    var hasPortal: Bool { apiBase() != nil }

    /// `viewLive` shows a downloaded collection from the portal's tiles instead of its copy on the phone.
    func load(collectionId: String, viewLive: Bool = false) async -> MapContent? {
        guard let account = await scope(), let collection = try? await db.collection(id: collectionId) else { return nil }
        // Another account's copy on this phone is not this account's to read: it is shown live, as on Android.
        let owned = account.ownsCollection(collection)
        guard owned || apiBase() != nil else { return nil }
        let layerRows = (try? await db.layers(collectionId: collectionId)) ?? []
        let local = layerRows.map { LocalLayer(dataLayerId: $0.dataLayerId, layerKey: $0.layerKey, label: $0.label, geometryType: $0.geometryType) }
        let phase = Date()
        // Never downloaded (only provisioned for capture), shown live, or another account's copy: the layers draw from the portal.
        let live = (collection.downloadedAt == nil || viewLive || !owned) && apiBase() != nil
        // A live map the portal did not answer for, with no saved copy of it, has nothing to draw. It is a failure to open
        // (nil), not an empty grey map that tells the person to go online.
        let read = await descriptorOrNil(mapId: collection.mapId, timeout: live ? Self.liveFetchTimeout : Self.fetchTimeout)
        guard let descriptor = read ?? (live ? nil : MapDescriptor(layers: [], basemapItemId: nil, basemap: nil)) else {
            MapOpenLog.note("map: the portal's map \(collection.mapId) could not be read and none is saved")
            return nil
        }
        MapOpenLog.note("map: descriptor read (\(MapOpenLog.ms(since: phase)) ms)")
        let layers = MapDescriptors.orderLayers(refs: descriptor.layers, local: local)

        // Inserts queued on this phone and not yet sent draw with the downloaded features, so a capture is seen at once
        // (Android's `withQueued`).
        let queued = ((try? await db.queuedRows(collectionId: collectionId)) ?? []).filter {
            $0.op == "insert" && $0.ownerUserId == account.userId && $0.portal == account.portal
        }
        // A feature deleted on this phone leaves the map at once, before the delete reaches the portal.
        let deleted = Set(((try? await db.queuedRows(collectionId: collectionId)) ?? [])
            .filter { $0.op == "delete" && $0.ownerUserId == account.userId && $0.portal == account.portal }.map(\.globalId))
        // A shape moved on this phone draws where it was moved to, before the portal has it.
        var moved: [String: JSONValue] = [:]
        let allRows = (try? await db.queuedRows(collectionId: collectionId)) ?? []
        let ordered = allRows.sorted { $0.queuedAt < $1.queuedAt }
        for row in ordered where row.op == "update" {
            guard row.ownerUserId == account.userId, row.portal == account.portal else { continue }
            if let text = row.geometryJson, let g = JSONValue.parse(text) { moved[row.globalId] = g }
        }
        var geoJson: [String: String] = [:]
        var sampled: [JSONValue] = []
        // A live map's layers draw from the portal's tiles, not the database.
        for spec in layers {
            let stored = live ? [] : ((try? await db.features(collectionId: collectionId, dataLayerId: spec.dataLayerId, layerKey: spec.layerKey)) ?? [])
            let rows = stored.filter { !deleted.contains($0.globalId) }
            // A queued insert whose cached copy is already there (a send landed, or the app was killed between the
            // two steps) is drawn once, from the cache.
            let cachedIds = Set(stored.map(\.globalId))
            let pending = queued.filter { $0.dataLayerId == spec.dataLayerId && $0.layerKey == spec.layerKey && !cachedIds.contains($0.globalId) }
            var texts: [String] = []
            for row in rows {
                let withId = Self.withGlobalId(row.featureJson, row.globalId)
                texts.append(Self.withGeometry(withId, moved[row.globalId]))
            }
            texts += pending.compactMap(Self.pendingFeature)
            geoJson[spec.id] = Self.featureCollection(texts)
            if sampled.count < Self.boundsSample {
                for row in rows.prefix(Self.boundsSample - sampled.count) {
                    if let f = JSONValue.parse(row.featureJson) { sampled.append(f) }
                }
            }
        }

        let areas = Self.offlineAreas(collection.dataJson)
        let packageRows = (try? await db.packages(collectionId: collectionId)) ?? []
        let packages: [PackageExtent] = packageRows.compactMap { pkg in
            let url = pkg.fileURL(in: supportDir)
            guard FileManager.default.fileExists(atPath: url.path) else { return nil }
            let area = areas[OfflinePackageKeys.areaOf(pkg.areaId)]
            let basemapName = OfflinePackageKeys.basemapOf(pkg.areaId).flatMap { id in descriptor.options.first(where: { $0.id == id })?.label }
            // The collection's stored copy of the area can be missing or old (the owner added the area after the
            // last full download). The file states its own box, so a package on the phone still draws.
            let own = area?.bbox.count == 4 ? nil : PMTilesHeader.read(at: url)
            return PackageExtent(areaId: pkg.areaId, areaName: pkg.areaName, filePath: url.path,
                                 bbox: area?.bbox.count == 4 ? area!.bbox : (own?.bbox ?? []),
                                 minZoom: area?.minZoom ?? own?.minZoom ?? 0, maxZoom: area?.maxZoom ?? own?.maxZoom ?? 22,
                                 basemapId: OfflinePackageKeys.basemapOf(pkg.areaId), basemapName: basemapName)
        }
        var tiles: [String: String] = [:]
        var bounds = GeoBounds.ofFeatures(sampled) ?? packages.first(where: { $0.bbox.count == 4 })?.bbox
        if live, let base = apiBase() {
            for spec in layers { tiles[spec.id] = Self.tileUrl(apiBase: base, dataLayerId: spec.dataLayerId, layerKey: spec.layerKey) }
            let boundsStart = Date()
            bounds = await liveBounds(layers)
            MapOpenLog.note("map: live bounds read (\(MapOpenLog.ms(since: boundsStart)) ms)")
        }
        return MapContent(collectionId: collectionId, title: collection.title, layers: layers, geoJson: geoJson, packages: packages,
                          onlineBasemap: descriptor.basemap, onlineBasemapId: descriptor.basemapItemId, mapId: collection.mapId,
                          basemapOptions: descriptor.options, bounds: bounds, vectorTiles: tiles,
                          glyphsUrl: apiBase().map { Self.glyphsUrl(apiBase: $0) },
                          downloaded: owned && collection.downloadedAt != nil)
    }

    /// Whether the portal answers, asked with one quick authed read of the collection's first data layer. Going live
    /// shows nothing but blank layers when the phone has a signal and no data path, so the switch asks first.
    func canReachPortal(collectionId: String) async -> Bool {
        guard let api = portal(), let layers = try? await db.layers(collectionId: collectionId),
              let dataLayerId = layers.first?.dataLayerId else { return false }
        let item: ItemSummary? = await Self.withTimeout(Self.fetchTimeout) { try await api.getItem(id: dataLayerId) }
        return item != nil
    }

    /// Each layer's `FeatureField[]` text, keyed `dataLayerId/layerKey`: the order and labels of the answers a list shows.
    func layerFields(collectionId: String) async -> [String: String] {
        let rows = (try? await db.layers(collectionId: collectionId)) ?? []
        var out: [String: String] = [:]
        for row in rows {
            let key = "\(row.dataLayerId)/\(row.layerKey)"
            if out[key] != nil { continue }
            // A layer with a form is summarised by what the form asks, the same answers the details sheet lists.
            var schema: String?
            if let formId = row.boundFormItemId { schema = (try? await db.form(id: formId))?.schemaJson }
            out[key] = RecordsInView.formFields(schemaJson: schema) ?? row.fieldsJson
        }
        return out
    }

    /// A layer's features inside `bbox` straight from the portal, for a collection that is not on the phone: the
    /// FeatureCollection text, and whether there are more than one page holds. Nil when the portal does not answer in 25 s.
    func liveFeatures(collectionId: String, spec: MapLayerSpec, bbox: [Double], limit: Int) async -> (collection: String, more: Bool)? {
        guard let api = portal() else { return nil }
        let data: Data? = await Self.withTimeout(25) {
            try await api.getLayerGeoJson(dataLayerId: spec.dataLayerId, layerKey: spec.layerKey, bbox: bbox, limit: limit,
                                          cursor: nil, at: nil, dataCollectionId: collectionId)
        }
        guard let data, let text = String(data: data, encoding: .utf8), let body = JSONValue.parse(text),
              body["features"]?.arrayValue != nil else { return nil }
        var more = false
        if case .string(let c)? = body["nextCursor"], !c.isEmpty { more = true }
        return (text, more)
    }

    /// `GET /api/items/{id}/layers/{key}/tile/{z}/{x}/{y}.mvt`, the portal's per-layer vector tile route. The ids are
    /// percent-encoded; `{z}` `{x}` `{y}` are left for MapLibre to fill in.
    /// The portal's map fonts as a MapLibre `glyphs` template. The fonts are static files of the web app, on the same
    /// address as the API without its `/api` tail (the PWA's offline basemap reads them there too).
    static func glyphsUrl(apiBase: String) -> String {
        var base = apiBase.trimmingTrailingSlashes()
        if base.hasSuffix("/api") { base.removeLast(4) }
        return base + "/basemap/fonts/{fontstack}/{range}.pbf"
    }

    static func tileUrl(apiBase: String, dataLayerId: String, layerKey: String) -> String {
        "\(apiBase.trimmingTrailingSlashes())/items/\(PortalClient.pathSegment(dataLayerId))/layers/\(PortalClient.pathSegment(layerKey))/tile/{z}/{x}/{y}.mvt"
    }

    /// The box around the layers' stored extents (`bbox` on each sublayer of its data layer item), nil when none is known.
    /// Best effort and quick: a slow portal leaves the map unframed rather than late.
    private func liveBounds(_ layers: [MapLayerSpec]) async -> [Double]? {
        guard let api = portal() else { return nil }
        // One data layer after another made a portal that answers slowly cost the map 5 s per data layer, so they are
        // asked together and the whole wait is one budget.
        let ids = Set(layers.map(\.dataLayerId)).sorted()
        let boxes: [[Double]] = await withTaskGroup(of: [[Double]].self) { group in
            for dataLayerId in ids {
                let specs = layers.filter { $0.dataLayerId == dataLayerId }
                group.addTask {
                    guard let item = await Self.withTimeout(Self.fetchTimeout, { try await api.getItem(id: dataLayerId) }) else { return [] }
                    var found: [[Double]] = []
                    for spec in specs {
                        if let box = Self.sublayerBounds(item.data, layerKey: spec.layerKey) { found.append(box); continue }
                        // A layer made through the API can carry no stored extent; the portal still knows it (TileJSON), so the
                        // map opens on the data, not on the whole world (as Android does).
                        if let box = await Self.layerBounds(api, dataLayerId: dataLayerId, layerKey: spec.layerKey) { found.append(box) }
                    }
                    return found
                }
            }
            var all: [[Double]] = []
            for await part in group { all += part }
            return all
        }
        return Self.union(boxes)
    }

    /// The portal's own extent for a layer (TileJSON), within the quick budget; nil when unknown or slow.
    private static func layerBounds(_ api: DownloadAPI, dataLayerId: String, layerKey: String) async -> [Double]? {
        let answer: [Double]?? = await withTimeout(fetchTimeout) { try await api.layerBounds(dataLayerId: dataLayerId, layerKey: layerKey) }
        guard let inner = answer else { return nil }
        return inner
    }

    static func sublayerBounds(_ data: JSONValue?, layerKey: String) -> [Double]? {
        let sub = (data?["layers"]?.arrayValue ?? []).first { $0["id"]?.stringValue == layerKey }
        let box = (sub?["bbox"]?.arrayValue ?? []).compactMap(\.doubleValue)
        return box.count == 4 ? box : nil
    }

    static func union(_ boxes: [[Double]]) -> [Double]? {
        let valid = boxes.filter { $0.count == 4 }
        guard !valid.isEmpty else { return nil }
        return [valid.map { $0[0] }.min()!, valid.map { $0[1] }.min()!, valid.map { $0[2] }.max()!, valid.map { $0[3] }.max()!]
    }

    /// The org's basemap library for the picker, read after the map is already showing so it never delays
    /// opening it, and saved with the cached map for offline use. Nil when it cannot be read.
    func refreshBasemapOptions(mapId: String) async -> [BasemapOption]? {
        guard let api = portal() else { return nil }
        let items: [ItemSummary]? = await Self.withTimeout(Self.fetchTimeout) { try await api.listBasemaps(limit: 200) }
        guard let items else { return nil }
        let options = MapDescriptors.basemapOptions(items: items, apiBase: apiBase())
        let file = cacheDir.appendingPathComponent(Self.descriptorName(mapId))
        if var current = cachedDescriptor(file) {
            current.options = options
            try? MapDescriptors.encode(current).write(to: file, atomically: true, encoding: .utf8)
        }
        return options
    }

    private static func descriptorName(_ mapId: String) -> String {
        "map-" + mapId.filter { $0.isLetter || $0.isNumber || $0 == "-" } + ".json"
    }

    /// The name the map's layer list gives each drawn layer, keyed `dataLayerId/layerKey`, from the cached map (no
    /// network, so it is quick and works offline). Empty when the map was never read; a layer left out keeps its own label.
    func layerTitles(collectionId: String) async -> [String: String] {
        guard let collection = try? await db.collection(id: collectionId),
              let descriptor = cachedDescriptor(cacheDir.appendingPathComponent(Self.descriptorName(collection.mapId))) else { return [:] }
        let rows = (try? await db.layers(collectionId: collectionId)) ?? []
        let local = rows.map { LocalLayer(dataLayerId: $0.dataLayerId, layerKey: $0.layerKey, label: $0.label, geometryType: $0.geometryType) }
        var out: [String: String] = [:]
        for spec in MapDescriptors.orderLayers(refs: descriptor.layers, local: local) { out["\(spec.dataLayerId)/\(spec.layerKey)"] = spec.title }
        return out
    }

    /// The collection's layers as the map draws them (shape, colours, renderer), keyed `dataLayerId/layerKey`, from the
    /// cached map (no network, so it is quick and works offline). A layer the map does not name takes its plain look.
    func layerSpecs(collectionId: String) async -> [String: MapLayerSpec] {
        guard let collection = try? await db.collection(id: collectionId) else { return [:] }
        let refs = collection.mapId.isEmpty ? [] : (cachedDescriptor(cacheDir.appendingPathComponent(Self.descriptorName(collection.mapId)))?.layers ?? [])
        let rows = (try? await db.layers(collectionId: collectionId)) ?? []
        let local = rows.map { LocalLayer(dataLayerId: $0.dataLayerId, layerKey: $0.layerKey, label: $0.label, geometryType: $0.geometryType) }
        var out: [String: MapLayerSpec] = [:]
        for spec in MapDescriptors.orderLayers(refs: refs, local: local) { out["\(spec.dataLayerId)/\(spec.layerKey)"] = spec }
        return out
    }

    /// The map item and its basemap from the portal (cached), or the cached copy when the portal cannot be reached.
    private func descriptorFor(mapId: String) async -> MapDescriptor {
        await descriptorOrNil(mapId: mapId, timeout: Self.fetchTimeout) ?? MapDescriptor(layers: [], basemapItemId: nil, basemap: nil)
    }

    /// The map and its basemap from the portal, or the copy saved on this phone when the portal did not answer within
    /// `timeout` seconds; nil when neither is there. Callers that must tell "no map" from "could not read it" use this.
    private func descriptorOrNil(mapId: String, timeout: TimeInterval) async -> MapDescriptor? {
        let name = Self.descriptorName(mapId)
        let file = cacheDir.appendingPathComponent(name)
        if let api = portal() {
            let fresh: MapDescriptor? = await Self.withTimeout(timeout) {
                let mapItem: ItemSummary
                do { mapItem = try await api.getItem(id: mapId) } catch { LiveOpenNote.shared.note(error); throw error }
                let parsed = MapDescriptors.parseMapItem(data: mapItem.data)
                var basemap: OnlineBasemap?
                var basemapUnread = false
                if let id = parsed.basemapItemId {
                    if let item = try? await api.getItem(id: id) {
                        basemap = MapDescriptors.parseBasemapItem(data: item.data, itemId: id, apiBase: self.apiBase())
                    } else {
                        basemapUnread = true
                    }
                }
                var basemapItemId = parsed.basemapItemId
                // A map saved with no basemap draws the portal's default one on the web, so it does here too. So does one
                // whose basemap item the portal would not give this phone (a read that failed): a plain background is worse
                // than the default. A basemap that was read and cannot be drawn here is left as it is.
                if basemapItemId == nil || basemapUnread, let items = try? await api.listBasemaps(limit: 200),
                   let pick = MapDescriptors.defaultBasemapItem(items: items, apiBase: self.apiBase()) {
                    basemapItemId = pick.id
                    basemap = pick.basemap
                }
                return MapDescriptor(layers: parsed.layers, basemapItemId: basemapItemId, basemap: basemap)
            }
            if var fresh {
                // The picker's list is refreshed separately; until then the last cached one stands.
                fresh.options = cachedDescriptor(file)?.options ?? []
                try? FileManager.default.createDirectory(at: cacheDir, withIntermediateDirectories: true)
                try? MapDescriptors.encode(fresh).write(to: file, atomically: true, encoding: .utf8)
                return fresh
            }
        }
        return cachedDescriptor(file)
    }

    private func cachedDescriptor(_ file: URL) -> MapDescriptor? {
        guard let text = try? String(contentsOf: file, encoding: .utf8), let json = JSONValue.parse(text) else { return nil }
        return MapDescriptors.decode(json)
    }

    struct Area: Equatable {
        var bbox: [Double]
        var minZoom: Int
        var maxZoom: Int
    }

    static func offlineAreas(_ dataJson: String) -> [String: Area] {
        guard let data = JSONValue.parse(dataJson) else { return [:] }
        var out: [String: Area] = [:]
        for el in data["offlineAreas"]?.arrayValue ?? [] {
            guard let id = el["id"]?.stringValue, let box = el["bbox"]?.arrayValue else { continue }
            let nums = box.compactMap(\.doubleValue)
            guard nums.count == box.count else { continue }
            out[id] = Area(bbox: nums, minZoom: el["minZoom"]?.intValue ?? 0, maxZoom: el["maxZoom"]?.intValue ?? 22)
        }
        return out
    }

    /// Joins stored Feature texts into one FeatureCollection without re-parsing them.
    /// The feature with this shape in place of its own, or as it is when there is none (or it cannot be read).
    static func withGeometry(_ featureJson: String, _ geometry: JSONValue?) -> String {
        guard let geometry, case .object(var feature)? = JSONValue.parse(featureJson) else { return featureJson }
        feature["geometry"] = geometry
        return JSONValue.object(feature).jsonString
    }

    /// A queued insert as a GeoJSON Feature, or nil when it carries no shape.
    static func pendingFeature(_ row: QueueRecord) -> String? {
        guard let geometry = row.geometryJson.flatMap({ JSONValue.parse($0) }) else { return nil }
        var props = row.propertiesJson.flatMap { JSONValue.parse($0) }?.objectValue ?? [:]
        // A string feature id is not reliably handed back by a map query, so the tap reads the id from here.
        props["_global_id"] = .string(row.globalId)
        let properties = JSONValue.object(props)
        return JSONValue.object(["type": .string("Feature"), "id": .string(row.globalId), "geometry": geometry,
                                 "properties": properties]).jsonString
    }

    /// The stored feature with its id also in `_global_id`, which is what a tap on the map reads back (a string feature id
    /// is not reliably returned by a map query). Left as it is when the property is already there.
    static func withGlobalId(_ featureJson: String, _ globalId: String) -> String {
        if featureJson.contains("\"_global_id\"") { return featureJson }
        guard case .object(var feature)? = JSONValue.parse(featureJson) else { return featureJson }
        var props = feature["properties"]?.objectValue ?? [:]
        props["_global_id"] = .string(globalId)
        feature["properties"] = .object(props)
        return JSONValue.object(feature).jsonString
    }

    static func featureCollection(_ featureJson: [String]) -> String {
        "{\"type\":\"FeatureCollection\",\"features\":[" + featureJson.joined(separator: ",") + "]}"
    }

    /// The operation's result, or nil if it throws or takes longer than `seconds`. Returns at the deadline even when the
    /// operation does not stop for a cancel (a task group would wait for it, and a hung request then held the map for as
    /// long as the request lasted, one wait after another). Cancelling the caller returns nil at once. The operation must
    /// only read and return: a late one is dropped, so anything it wrote itself would still happen.
    static func withTimeout<T: Sendable>(_ seconds: TimeInterval, _ operation: @escaping @Sendable () async throws -> T) async -> T? {
        let race = Race<T>()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { (continuation: CheckedContinuation<T?, Never>) in
                let work = Task {
                    let value = try? await operation()
                    race.finish(value)
                }
                let sleeper = Task {
                    try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                    race.finish(nil)
                }
                // Sets the continuation last; a finish or cancel that came earlier resumes it here.
                race.start(continuation, work: work, sleeper: sleeper)
            }
        } onCancel: {
            race.finish(nil)
        }
    }

    /// One result for a read and its deadline: the first to finish resumes the caller once and stops the other task.
    private final class Race<T: Sendable>: @unchecked Sendable {
        private let lock = NSLock()
        private var continuation: CheckedContinuation<T?, Never>?
        private var early: (done: Bool, value: T?) = (false, nil)
        private var work: Task<Void, Never>?
        private var sleeper: Task<Void, Never>?

        func start(_ c: CheckedContinuation<T?, Never>, work: Task<Void, Never>, sleeper: Task<Void, Never>) {
            lock.lock()
            self.work = work; self.sleeper = sleeper
            if early.done {
                let value = early.value
                lock.unlock()
                work.cancel(); sleeper.cancel()
                c.resume(returning: value)
            } else {
                continuation = c
                lock.unlock()
            }
        }

        func finish(_ value: T?) {
            lock.lock()
            if early.done { lock.unlock(); return }
            early = (true, value)
            let c = continuation
            continuation = nil
            let w = work, s = sleeper
            lock.unlock()
            w?.cancel(); s?.cancel()
            c?.resume(returning: value)
        }
    }
}
