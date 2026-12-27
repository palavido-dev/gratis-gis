// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

struct SortField: Identifiable, Equatable {
    let name: String
    let label: String
    var id: String { name }
}

struct ViewGroup: Identifiable {
    let layerId: String
    let records: [ViewRecord]
    var id: String { layerId }
}

/// The map's camera, and the list's search, sort and picked row, as they were before Zoom moved them.
struct PreviousView: Equatable {
    let center: LatLon
    let zoom: Double
    let heading: Double
    let query: String
    let sort: ViewSort
    let picked: String?
}

/// What the "records in view" list shows and remembers. Lives as long as the map screen, so a record's details opened
/// over the list leave the search, the sort, the folds and the pick as they were. Mirrors Android's `RecordsInViewSheet`.
///
/// A downloaded collection is read from the phone (`MapContent.geoJson`, which has this account's unsent edits in it),
/// so it works offline. One that is not downloaded is asked of the portal for the view's box while online.
@MainActor
final class RecordsInViewModel: ObservableObject {
    @Published var query = "" { didSet { if oldValue != query { rebuild() } } }
    @Published var sort: ViewSort = .distance { didSet { if oldValue != sort { rebuild() } } }
    /// The one row picked out on the map (`ViewRecord.id`). Nothing else is ever selected.
    @Published var picked: String?
    @Published var folded: Set<String> = []
    /// Where the map and the list stood before Zoom, so one tap brings them back. Nil when nothing was zoomed.
    @Published var previous: PreviousView?
    /// After going back, the row to scroll to, and how many reads had finished when Back was tapped. The scroll waits for a
    /// later read (the list of the restored view), because until then the rows are still the zoomed-in ones.
    struct ScrollBack: Equatable { let id: String; let afterReads: Int }
    @Published var scrollBackTo: ScrollBack?
    /// Counts every finished read of the view.
    private(set) var reads = 0
    @Published private(set) var rows: [ViewRecord] = []
    @Published private(set) var distances: [String: Double] = [:]
    @Published private(set) var total = 0
    @Published private(set) var capped = false
    @Published private(set) var offlineLive = false
    @Published private(set) var unreachable = false
    @Published private(set) var loaded = false
    @Published private(set) var noRecordsAtAll = false
    @Published private(set) var sortFields: [SortField] = []
    /// Layers in map order, with their names, for the group headers.
    @Published private(set) var layerOrder: [String] = []
    @Published private(set) var layerTitles: [String: String] = [:]
    @Published private(set) var symbols: [String: RecordSymbol] = [:]

    var pickedRecord: ViewRecord? { rows.first { $0.id == picked } }

    private var all: [ViewRecord] = []
    private var origin = LatLon(lat: 0, lon: 0)
    private var fieldsByLayer: [String: String] = [:]
    private var fieldsFor: String?
    private var indexes: [String: (text: String, features: [IndexedFeature])] = [:]
    private var cache: [String: ViewRecord] = [:]
    private var task: Task<Void, Never>?

    typealias LiveFetch = (_ collectionId: String, _ spec: MapLayerSpec, _ bbox: [Double], _ limit: Int) async -> (collection: String, more: Bool)?
    typealias FieldsFetch = (_ collectionId: String) async -> [String: String]

    private let liveFetch: LiveFetch
    private let fieldsFetch: FieldsFetch
    /// What the last portal fetch was for. The same question is not asked twice: a phone moving 10 m only changes the
    /// distances, not which records the portal has in the view.
    private struct FetchKey: Equatable {
        let collectionId: String
        let area: ViewArea
        let visible: Set<String>
        let online: Bool
        let geoJson: [String: String]
        /// Bumped when records were sent or changed on this phone, so the portal is asked again for the same view.
        let refresh: Int
    }
    private var fetchKey: FetchKey?
    private var fetched: (perLayer: [(spec: MapLayerSpec, features: [IndexedFeature])], capped: Bool, asked: Int, failed: Int)?

    init(repository: MapRepository) {
        liveFetch = { id, spec, bbox, limit in await repository.liveFeatures(collectionId: id, spec: spec, bbox: bbox, limit: limit) }
        fieldsFetch = { id in await repository.layerFields(collectionId: id) }
    }

    /// For tests: the portal's answers come from closures.
    init(live: @escaping LiveFetch, fields: @escaping FieldsFetch) {
        liveFetch = live
        fieldsFetch = fields
    }

    private typealias LayerFeatures = (spec: MapLayerSpec, features: [IndexedFeature])
    private typealias Picked = (spec: MapLayerSpec, feature: IndexedFeature)
    private typealias Built = (rows: [ViewRecord], distances: [String: Double], symbols: [String: RecordSymbol])

    /// What reading the layers gave: the features per layer, and what the portal said about them.
    private struct Collected {
        var perLayer: [LayerFeatures] = []
        var capped = false
        var asked = 0
        var failed = 0
        var anyRecords = false
        /// The answer of the last portal fetch was used again, nothing was asked.
        var reused = false
    }

    /// Look at the view again: after the map stops moving, a layer is switched, the phone moves, or the data changed.
    ///
    /// The work is in `read` and the steps it calls, each with its own types. It used to be one closure of about 100 lines
    /// here, which the Xcode 27 compiler gave up on ("failed to produce diagnostic for expression"). Same steps, same order.
    func update(content: MapContent, area: ViewArea?, visible: Set<String>, here: LatLon?, online: Bool, refresh: Int = 0) {
        task?.cancel()
        guard let area else { return }
        let live: Bool = content.onlineOnly
        let liveFetch: LiveFetch = liveFetch
        let fieldsFetch: FieldsFetch = fieldsFetch
        let key = FetchKey(collectionId: content.collectionId, area: area, visible: visible, online: online, geoJson: content.geoJson, refresh: refresh)
        task = Task { [weak self] in
            guard let self else { return }
            await self.read(content: content, area: area, visible: visible, here: here, live: live, online: online, key: key,
                            liveFetch: liveFetch, fieldsFetch: fieldsFetch)
        }
    }

    private func read(content: MapContent, area: ViewArea, visible: Set<String>, here: LatLon?, live: Bool, online: Bool, key: FetchKey,
                      liveFetch: LiveFetch, fieldsFetch: FieldsFetch) async {
        // The map settles first; the portal is asked less eagerly than the phone is read.
        let settle: UInt64 = live ? 400_000_000 : 120_000_000
        try? await Task.sleep(nanoseconds: settle)
        if Task.isCancelled { return }
        if fieldsFor != content.collectionId {
            fieldsByLayer = await fieldsFetch(content.collectionId)
            fieldsFor = content.collectionId
            cache = [:]
            indexes = [:]
            fetchKey = nil
        }
        if Task.isCancelled { return }
        describeLayers(content)
        let origin: LatLon = here ?? area.center
        self.origin = origin

        if live && !online {
            finish(all: [], distances: [:], total: 0, capped: false, offlineLive: true, unreachable: false, noRecords: false, symbols: [:])
            return
        }

        guard let got = await collect(content: content, area: area, visible: visible, live: live, key: key, liveFetch: liveFetch) else { return }
        if live && !got.reused {
            // A fresh answer from the portal: rows built from an older one may be out of date.
            cache = [:]
            if got.failed == 0 {
                fetchKey = key
                fetched = (perLayer: got.perLayer, capped: got.capped, asked: got.asked, failed: got.failed)
            } else {
                fetchKey = nil
                fetched = nil
            }
        }

        // Which are in view, the nearest kept past the cap, then each one read into a row.
        let inView = pick(from: got.perLayer, area: area, origin: origin)
        var picked: [Picked] = inView.picked
        if picked.count > RecordsInView.maxRows { picked = RecordsInViewModel.nearest(picked, to: origin) }
        let chosen: [Picked] = picked
        let known: [String: ViewRecord] = cache
        let fields: [String: String] = fieldsByLayer
        let built: Built = await Task.detached(priority: .userInitiated) {
            RecordsInViewModel.buildRows(picked: chosen, known: known, fields: fields, here: here)
        }.value
        if Task.isCancelled { return }
        for r in built.rows { cache["\(r.layerId)/\(r.globalId)"] = r }
        let unreachable: Bool = got.asked > 0 && got.failed == got.asked
        let noRecords: Bool = !live && !got.anyRecords && !got.perLayer.isEmpty
        finish(all: built.rows, distances: built.distances, total: inView.total, capped: got.capped, offlineLive: false,
               unreachable: unreachable, noRecords: noRecords, symbols: built.symbols)
    }

    /// The layer order, their names for the group headers, and the fields the list can be sorted by.
    private func describeLayers(_ content: MapContent) {
        layerOrder = content.layers.map(\.id)
        var titles: [String: String] = [:]
        for layer in content.layers where titles[layer.id] == nil { titles[layer.id] = layer.title }
        layerTitles = titles
        let fieldsJson: [String?] = content.layers.map { fieldsByLayer[$0.id] }
        var found: [SortField] = []
        for f in RecordsInView.sortableFields(fieldsJson) { found.append(SortField(name: f.name, label: f.label)) }
        sortFields = found
    }

    /// The features of every visible layer: read from the phone, or asked of the portal for the view's box. Nil when the
    /// read was cancelled part way.
    private func collect(content: MapContent, area: ViewArea, visible: Set<String>, live: Bool, key: FetchKey, liveFetch: LiveFetch) async -> Collected? {
        var out = Collected()
        if live, fetchKey == key, let f = fetched {
            out.perLayer = f.perLayer
            out.capped = f.capped
            out.asked = f.asked
            out.failed = f.failed
            out.anyRecords = out.perLayer.contains { !$0.features.isEmpty }
            out.reused = true
        }
        let bbox: [Double] = [area.west, area.south, area.east, area.north]
        for spec in content.layers where !out.reused && visible.contains(spec.id) {
            if live {
                out.asked += 1
                guard let got = await liveFetch(content.collectionId, spec, bbox, RecordsInView.maxRows) else { out.failed += 1; continue }
                if Task.isCancelled { return nil }
                out.capped = out.capped || got.more
                let layerId: String = spec.id
                let collection: String = got.collection
                let features: [IndexedFeature] = await Task.detached(priority: .userInitiated) {
                    RecordsInView.index(layerId: layerId, featureCollection: collection)
                }.value
                out.perLayer.append((spec: spec, features: features))
            } else {
                let text: String? = content.geoJson[spec.id]
                if let have = indexes[spec.id], have.text == text {
                    out.perLayer.append((spec: spec, features: have.features))
                } else {
                    let layerId: String = spec.id
                    let features: [IndexedFeature] = await Task.detached(priority: .userInitiated) {
                        RecordsInView.index(layerId: layerId, featureCollection: text)
                    }.value
                    if Task.isCancelled { return nil }
                    indexes[spec.id] = (text ?? "", features)
                    cache = [:]
                    out.perLayer.append((spec: spec, features: features))
                }
            }
            if let last = out.perLayer.last, !last.features.isEmpty { out.anyRecords = true }
        }
        if Task.isCancelled { return nil }
        return out
    }

    /// The features in view, with how many there were in all.
    private func pick(from perLayer: [LayerFeatures], area: ViewArea, origin: LatLon) -> (total: Int, picked: [Picked]) {
        var total = 0
        var picked: [Picked] = []
        for layer in perLayer {
            let found = RecordsInView.inView(layer.features, area: area, around: origin)
            total += found.total
            for f in found.features { picked.append((spec: layer.spec, feature: f)) }
        }
        return (total, picked)
    }

    /// The nearest `maxRows` of the features, nearest first.
    nonisolated private static func nearest(_ picked: [Picked], to origin: LatLon) -> [Picked] {
        var scored: [(item: Picked, metres: Double)] = []
        for item in picked {
            let at = LatLon(lat: item.feature.centerLat, lon: item.feature.centerLon)
            scored.append((item: item, metres: RecordsInView.metres(origin, at)))
        }
        scored.sort { $0.metres < $1.metres }
        var kept: [Picked] = []
        for entry in scored.prefix(RecordsInView.maxRows) { kept.append(entry.item) }
        return kept
    }

    /// Each picked feature read into a row (rows already built are reused), with its distance and symbol.
    nonisolated private static func buildRows(picked: [Picked], known: [String: ViewRecord], fields: [String: String], here: LatLon?) -> Built {
        var rows: [ViewRecord] = []
        var cache: [String: ViewRecord] = known
        for item in picked {
            let spec: MapLayerSpec = item.spec
            let f: IndexedFeature = item.feature
            let key: String = "\(f.layerId)/\(f.globalId)"
            if let hit = cache[key] { rows.append(hit); continue }
            let fj: String? = fields[spec.id]
            let r: ViewRecord = RecordsInView.record(f, dataLayerId: spec.dataLayerId, layerKey: spec.layerKey, fieldsJson: fj,
                                                     fallbackTitle: spec.title) { props in
                FeatureDetails.title(properties: props, order: FeatureDetails.order(fieldsJson: fj ?? "[]", properties: props))
            }
            cache[key] = r
            rows.append(r)
        }
        var dist: [String: Double] = [:]
        if let here {
            for r in rows { dist[r.id] = RecordsInViewModel.distance(from: here, to: r) }
        }
        var specs: [String: MapLayerSpec] = [:]
        for item in picked where specs[item.spec.id] == nil { specs[item.spec.id] = item.spec }
        var symbols: [String: RecordSymbol] = [:]
        for r in rows { if let spec = specs[r.layerId] { symbols[r.id] = RecordSymbols.of(spec, r.properties) } }
        return (rows: rows, distances: dist, symbols: symbols)
    }

    private func finish(all: [ViewRecord], distances: [String: Double], total: Int, capped: Bool, offlineLive: Bool,
                        unreachable: Bool, noRecords: Bool, symbols: [String: RecordSymbol]) {
        self.all = all
        self.distances = distances
        self.total = total
        self.capped = capped
        self.offlineLive = offlineLive
        self.unreachable = unreachable
        self.noRecordsAtAll = noRecords
        self.symbols = symbols
        loaded = true
        reads += 1
        rebuild()
    }

    /// Search and sort what is in view.
    private func rebuild() {
        let matches = RecordsInView.search(all, query: query)
        let origin = origin
        let dist = distances
        rows = RecordsInView.sorted(matches, by: sort) { r in dist[r.id] ?? RecordsInViewModel.distance(from: origin, to: r) }
    }

    nonisolated static func distance(from: LatLon, to r: ViewRecord) -> Double {
        let at = Navigation.target(r.geometry, from: from) ?? r.center
        return Navigation.distanceMetres(from, at)
    }

    /// Rows grouped by layer, in the map's layer order.
    var groups: [ViewGroup] { RecordsInView.grouped(rows, layerOrder: layerOrder).map { ViewGroup(layerId: $0.layerId, records: $0.records) } }
}
