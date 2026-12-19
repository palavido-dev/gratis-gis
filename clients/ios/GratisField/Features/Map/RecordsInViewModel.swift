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

    /// Look at the view again: after the map stops moving, a layer is switched, the phone moves, or the data changed.
    func update(content: MapContent, area: ViewArea?, visible: Set<String>, here: LatLon?, online: Bool, refresh: Int = 0) {
        task?.cancel()
        guard let area else { return }
        let live = content.onlineOnly
        let liveFetch = liveFetch
        let fieldsFetch = fieldsFetch
        let key = FetchKey(collectionId: content.collectionId, area: area, visible: visible, online: online, geoJson: content.geoJson, refresh: refresh)
        task = Task { [weak self] in
            guard let self else { return }
            // The map settles first; the portal is asked less eagerly than the phone is read.
            try? await Task.sleep(nanoseconds: live ? 400_000_000 : 120_000_000)
            if Task.isCancelled { return }
            if self.fieldsFor != content.collectionId {
                self.fieldsByLayer = await fieldsFetch(content.collectionId)
                self.fieldsFor = content.collectionId
                self.cache = [:]
                self.indexes = [:]
                self.fetchKey = nil
            }
            if Task.isCancelled { return }
            self.layerOrder = content.layers.map(\.id)
            self.layerTitles = Dictionary(content.layers.map { ($0.id, $0.title) }, uniquingKeysWith: { a, _ in a })
            self.sortFields = RecordsInView.sortableFields(content.layers.map { self.fieldsByLayer[$0.id] })
                .map { SortField(name: $0.name, label: $0.label) }
            let origin = here ?? area.center
            self.origin = origin

            if live && !online {
                self.finish(all: [], distances: [:], total: 0, capped: false, offlineLive: true, unreachable: false, noRecords: false, symbols: [:])
                return
            }

            var perLayer: [(spec: MapLayerSpec, features: [IndexedFeature])] = []
            var capped = false
            var asked = 0, failed = 0
            var anyRecords = false
            var reused = false
            if live, self.fetchKey == key, let f = self.fetched {
                perLayer = f.perLayer; capped = f.capped; asked = f.asked; failed = f.failed
                anyRecords = perLayer.contains { !$0.features.isEmpty }
                reused = true
            }
            for spec in content.layers where !reused && visible.contains(spec.id) {
                if live {
                    asked += 1
                    guard let got = await liveFetch(content.collectionId, spec, [area.west, area.south, area.east, area.north],
                                                    RecordsInView.maxRows) else { failed += 1; continue }
                    if Task.isCancelled { return }
                    capped = capped || got.more
                    let features = await Task.detached(priority: .userInitiated) { RecordsInView.index(layerId: spec.id, featureCollection: got.collection) }.value
                    perLayer.append((spec, features))
                } else {
                    let text = content.geoJson[spec.id]
                    if let have = self.indexes[spec.id], have.text == text {
                        perLayer.append((spec, have.features))
                    } else {
                        let features = await Task.detached(priority: .userInitiated) { RecordsInView.index(layerId: spec.id, featureCollection: text) }.value
                        if Task.isCancelled { return }
                        self.indexes[spec.id] = (text ?? "", features)
                        self.cache = [:]
                        perLayer.append((spec, features))
                    }
                }
                if let last = perLayer.last, !last.features.isEmpty { anyRecords = true }
            }
            if Task.isCancelled { return }
            if live && !reused {
                // A fresh answer from the portal: rows built from an older one may be out of date.
                self.cache = [:]
                self.fetchKey = failed == 0 ? key : nil
                self.fetched = failed == 0 ? (perLayer, capped, asked, failed) : nil
            }

            // Which are in view, the nearest kept past the cap, then each one read into a row.
            var total = 0
            var picked: [(MapLayerSpec, IndexedFeature)] = []
            for (spec, features) in perLayer {
                let found = RecordsInView.inView(features, area: area, around: origin)
                total += found.total
                for f in found.features { picked.append((spec, f)) }
            }
            if picked.count > RecordsInView.maxRows {
                picked = picked
                    .map { ($0, RecordsInView.metres(origin, LatLon(lat: $0.1.centerLat, lon: $0.1.centerLon))) }
                    .sorted { $0.1 < $1.1 }
                    .prefix(RecordsInView.maxRows)
                    .map { $0.0 }
            }
            let known = self.cache
            let fields = self.fieldsByLayer
            let built: (rows: [ViewRecord], distances: [String: Double], symbols: [String: RecordSymbol]) = await Task.detached(priority: .userInitiated) {
                var rows: [ViewRecord] = []
                var cache = known
                for (spec, f) in picked {
                    let key = "\(f.layerId)/\(f.globalId)"
                    if let hit = cache[key] { rows.append(hit); continue }
                    let fj = fields[spec.id]
                    let r = RecordsInView.record(f, dataLayerId: spec.dataLayerId, layerKey: spec.layerKey, fieldsJson: fj,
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
                var symbols: [String: RecordSymbol] = [:]
                let specs = Dictionary(picked.map { ($0.0.id, $0.0) }, uniquingKeysWith: { a, _ in a })
                for r in rows { if let spec = specs[r.layerId] { symbols[r.id] = RecordSymbols.of(spec, r.properties) } }
                return (rows, dist, symbols)
            }.value
            if Task.isCancelled { return }
            for r in built.rows { self.cache["\(r.layerId)/\(r.globalId)"] = r }
            self.finish(all: built.rows, distances: built.distances, total: total, capped: capped, offlineLive: false,
                        unreachable: asked > 0 && failed == asked, noRecords: !live && !anyRecords && !perLayer.isEmpty, symbols: built.symbols)
        }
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
