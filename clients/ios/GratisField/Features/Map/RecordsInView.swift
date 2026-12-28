// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// "Records in view": which cached features are inside the map's current view, what each row says, and how the list is
/// searched, sorted and grouped. Pure Swift, tested without MapLibre. Mirrors Android's `RecordsInView.kt`.

/// The part of the map on screen as a four cornered shape (top left, top right, bottom right, bottom left), so a rotated
/// map is still answered correctly. Planar maths on longitude and latitude, which is exact enough for an area the size
/// of a phone screen.
struct ViewArea: Equatable {
    let corners: [LatLon]
    let west: Double
    let east: Double
    let south: Double
    let north: Double
    let center: LatLon

    init?(corners: [LatLon]) {
        guard corners.count == 4 else { return nil }
        self.corners = corners
        let lons = corners.map { $0.lon }
        let lats = corners.map { $0.lat }
        west = lons.min() ?? 0
        east = lons.max() ?? 0
        south = lats.min() ?? 0
        north = lats.max() ?? 0
        center = LatLon(lat: lats.reduce(0, +) / 4, lon: lons.reduce(0, +) / 4)
    }

    /// Whether the box touches the view. A box with no span (one point) is a point test. The separating axis test: the
    /// box's own axes (the envelope check) and the view's four edge normals.
    func intersects(west w: Double, south s: Double, east e: Double, north n: Double) -> Bool {
        if e < west || w > east || n < south || s > north { return false }
        let boxX = [w, e, e, w]
        let boxY = [s, s, n, n]
        for i in 0..<4 {
            let a = corners[i]
            let b = corners[(i + 1) % 4]
            // The edge runs (dx, dy) = (lon, lat); its normal is (-dy, dx).
            let nx = -(b.lat - a.lat)
            let ny = b.lon - a.lon
            var viewMin = Double.infinity, viewMax = -Double.infinity
            for c in corners {
                let p = c.lon * nx + c.lat * ny
                viewMin = min(viewMin, p)
                viewMax = max(viewMax, p)
            }
            var boxMin = Double.infinity, boxMax = -Double.infinity
            for k in 0..<4 {
                let p = boxX[k] * nx + boxY[k] * ny
                boxMin = min(boxMin, p)
                boxMax = max(boxMax, p)
            }
            if boxMax < viewMin || boxMin > viewMax { return false }
        }
        return true
    }
}

/// One cached feature, reduced to what finding it in the view needs; its properties are read only for rows that are listed.
struct IndexedFeature {
    let layerId: String
    let globalId: String
    let feature: JSONValue
    let west: Double
    let south: Double
    let east: Double
    let north: Double

    var centerLat: Double { (south + north) / 2 }
    var centerLon: Double { (west + east) / 2 }
}

/// What a row of the list shows and is searched by.
struct ViewRecord: Identifiable, Equatable {
    let layerId: String
    let dataLayerId: String
    let layerKey: String
    let globalId: String
    let title: String
    /// The first few answers other than the title, as "Label: value".
    let extras: [String]
    let geometry: JSONValue?
    let properties: [String: JSONValue]
    /// The middle of the box around the record: the plain distance and where to look at a point.
    let center: LatLon
    let bbox: [Double]
    /// `_edited_at`, else `_created_at`, as stored (ISO text sorts by time); nil when the record has neither.
    let edited: String?
    /// Every answer, lower case, one string, for the search box.
    let searchText: String

    var id: String { "\(layerId)/\(globalId)" }
}

/// How the list is ordered.
enum ViewSort: Equatable {
    /// Nearest first: to the phone when it has a fix, else to the middle of the map.
    case distance
    /// Most recently edited (or created) first.
    case edited
    /// By name, A to Z.
    case title
    /// By one field's value, within each layer that has it.
    case field(String)

    var encoded: String {
        switch self {
        case .distance: return "distance"
        case .edited: return "edited"
        case .title: return "title"
        case .field(let name): return "field:\(name)"
        }
    }

    static func decode(_ text: String?) -> ViewSort {
        guard let text else { return .distance }
        if text == "edited" { return .edited }
        if text == "title" { return .title }
        if text.hasPrefix("field:") { return .field(String(text.dropFirst("field:".count))) }
        return .distance
    }
}

enum RecordsInView {
    /// The most rows parsed and listed at once; past this the nearest are kept and the sheet says so.
    static let maxRows = 1000

    /// How many answers a row shows under its title.
    static let extras = 2

    /// The features of one layer's FeatureCollection text, indexed by their box. A feature with no usable geometry or no
    /// id is left out (it has no place to be in view).
    static func index(layerId: String, featureCollection text: String?) -> [IndexedFeature] {
        guard let text, let collection = JSONValue.parse(text), let features = collection["features"]?.arrayValue else { return [] }
        return features.compactMap { f in
            guard let box = GeoBounds.ofFeatures([f]), let gid = globalId(of: f) else { return nil }
            return IndexedFeature(layerId: layerId, globalId: gid, feature: f, west: box[0], south: box[1], east: box[2], north: box[3])
        }
    }

    private static func globalId(of feature: JSONValue) -> String? {
        if let s = feature["properties"]?["_global_id"]?.stringValue, !s.isEmpty { return s }
        if let s = feature["id"]?.stringValue, !s.isEmpty { return s }
        return nil
    }

    struct Found {
        let features: [IndexedFeature]
        let total: Int
    }

    /// The features of `index` inside `area`. When more than `limit` are, the `limit` nearest to `around` are kept, and
    /// `total` still says how many there are.
    static func inView(_ index: [IndexedFeature], area: ViewArea, around: LatLon, limit: Int = maxRows) -> Found {
        let hits = index.filter { area.intersects(west: $0.west, south: $0.south, east: $0.east, north: $0.north) }
        if hits.count <= limit { return Found(features: hits, total: hits.count) }
        let nearest = hits
            .map { ($0, metres(around, LatLon(lat: $0.centerLat, lon: $0.centerLon))) }
            .sorted { $0.1 < $1.1 }
            .prefix(limit)
            .map { $0.0 }
        return Found(features: Array(nearest), total: hits.count)
    }

    /// The first few answers of a record other than its title, as "Label: value", in the layer's field order. Used by
    /// the in-view rows and by the "What is here" rows, so the two read alike.
    static func extrasOf(_ props: [String: JSONValue], fieldsJson: String?, title: String) -> [String] {
        let declared = declaredFields(fieldsJson)
        // With a field list, only those fields speak for the record: a stray key (an import stamp, a schema version) is
        // not something its form or its details show. Without one, every value does.
        let order = declared.map { $0.name } + (declared.isEmpty ? props.keys.sorted() : [])
        var labels: [String: String] = [:]
        for d in declared { labels[d.name] = d.label }
        var extra: [String] = []
        for k in order {
            if extra.count >= extras { break }
            if k.hasPrefix("_") { continue }
            guard let v = shown(props[k]), v != title else { continue }
            let label = (labels[k]?.isEmpty == false) ? labels[k]! : k
            extra.append(label + ": " + v)
        }
        return extra
    }

    /// One indexed feature as a row. `titleOf` is the details sheet's naming rule for the properties; a record it cannot
    /// name is called `fallbackTitle` (the layer's name). `fieldsJson` is the layer's field list, which gives the order
    /// and the labels of the answers shown under the title.
    static func record(_ f: IndexedFeature, dataLayerId: String, layerKey: String, fieldsJson: String?, fallbackTitle: String,
                       titleOf: ([String: JSONValue]) -> String?) -> ViewRecord {
        let props = f.feature["properties"]?.objectValue ?? [:]
        let geometry = f.feature["geometry"]
        let title = titleOf(props) ?? fallbackTitle
        let extra = extrasOf(props, fieldsJson: fieldsJson, title: title)
        func stamp(_ key: String) -> String? {
            guard case .string(let s)? = props[key], !s.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
            return s
        }
        var haystack = title
        for (k, v) in props where !k.hasPrefix("_") {
            if let s = shown(v) { haystack += " " + s }
        }
        return ViewRecord(layerId: f.layerId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: f.globalId, title: title,
                          extras: extra, geometry: geometry, properties: props,
                          center: LatLon(lat: f.centerLat, lon: f.centerLon), bbox: [f.west, f.south, f.east, f.north],
                          edited: stamp("_edited_at") ?? stamp("_created_at"), searchText: haystack.lowercased())
    }

    /// The answers a bound form asks for, as a field list (`name` and `label`) in form order: what the details sheet
    /// shows for a record, so a row summary never names a field the details leave out. Notes, dividers, hidden values
    /// and files are not answers a row can say, and a repeating group holds a list. Nil when the schema has no such
    /// question (the layer's own field list is used).
    static func formFields(schemaJson: String?) -> String? {
        guard let schemaJson, case .object(let schema)? = JSONValue.parse(schemaJson), let top = schema["questions"]?.arrayValue else { return nil }
        let skipped: Set<String> = ["note", "divider", "hidden", "image-display", "photo", "signature", "audio", "video", "file", "page", "group"]
        var out: [JSONValue] = []
        func walk(_ list: [JSONValue]) {
            for el in list {
                guard let q = el.objectValue else { continue }
                let type = q["type"]?.stringValue ?? ""
                var repeating = false
                if let r = q["repeat"] {
                    switch r {
                    case .null: repeating = false
                    case .bool(let b): repeating = b
                    case .string(let t): repeating = t != "false"
                    default: repeating = true
                    }
                }
                if let children = q["children"]?.arrayValue {
                    if !repeating { walk(children) }
                    continue
                }
                guard let id = q["id"]?.stringValue, !skipped.contains(type) else { continue }
                out.append(.object(["name": .string(id), "label": .string(q["label"]?.stringValue ?? id)]))
            }
        }
        walk(top)
        return out.isEmpty ? nil : JSONValue.array(out).jsonString
    }

    /// `name` and label of each field the layer declares, in its order.
    static func declaredFields(_ fieldsJson: String?) -> [(name: String, label: String)] {
        guard let fieldsJson, let arr = JSONValue.parse(fieldsJson)?.arrayValue else { return [] }
        return arr.compactMap { f in
            guard let name = f["name"]?.stringValue else { return nil }
            return (name: name, label: f["label"]?.stringValue ?? name)
        }
    }

    /// An answer as short text, or nil when it says nothing a row could show (empty, an id, a list, a nested object).
    static func shown(_ v: JSONValue?) -> String? {
        var s: String
        switch v {
        case .string(let raw)?: s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        case .number?, .bool?: s = FeatureDetails.text(v) ?? ""
        default: return nil
        }
        if s.isEmpty || FeatureDetails.isGuid(s) { return nil }
        // A date and time reads as its day; the details sheet has the rest.
        if s.count > 10, s.range(of: "^\\d{4}-\\d{2}-\\d{2}[T ]", options: .regularExpression) != nil { s = String(s.prefix(10)) }
        return s.count > 40 ? String(s.prefix(37)) + "..." : s
    }

    /// The rows that match `query` (every word must appear somewhere in the record), all of them when it is blank.
    static func search(_ records: [ViewRecord], query: String) -> [ViewRecord] {
        let words = query.lowercased().split(whereSeparator: { $0.isWhitespace }).map(String.init)
        if words.isEmpty { return records }
        return records.filter { r in words.allSatisfy { r.searchText.contains($0) } }
    }

    /// `records` in the order of `sort`. `distanceOf` is the distance in metres from the person (or the map's middle) to
    /// a record. Records a sort cannot place (no date, no value) go last. Ties keep their order.
    static func sorted(_ records: [ViewRecord], by sort: ViewSort, distanceOf: (ViewRecord) -> Double) -> [ViewRecord] {
        switch sort {
        case .distance:
            let keyed = records.enumerated().map { (i: $0.offset, r: $0.element, d: distanceOf($0.element)) }
            return keyed.sorted { $0.d != $1.d ? $0.d < $1.d : $0.i < $1.i }.map { $0.r }
        case .edited:
            let keyed = records.enumerated().map { (i: $0.offset, r: $0.element) }
            return keyed.sorted { a, b in
                switch (a.r.edited, b.r.edited) {
                case (nil, nil): return a.i < b.i
                case (nil, _): return false
                case (_, nil): return true
                case let (x?, y?): return x != y ? x > y : a.i < b.i
                }
            }.map { $0.r }
        case .title:
            let keyed = records.enumerated().map { (i: $0.offset, r: $0.element) }
            return keyed.sorted { a, b in
                let c = a.r.title.caseInsensitiveCompare(b.r.title)
                return c != .orderedSame ? c == .orderedAscending : a.i < b.i
            }.map { $0.r }
        case .field(let name):
            let keyed = records.enumerated().map { (i: $0.offset, r: $0.element, v: shown($0.element.properties[name])) }
            return keyed.sorted { a, b in
                switch (a.v, b.v) {
                case (nil, nil): return a.i < b.i
                case (nil, _): return false
                case (_, nil): return true
                case let (x?, y?):
                    if let nx = Double(x), let ny = Double(y) { return nx != ny ? nx < ny : a.i < b.i }
                    let c = x.caseInsensitiveCompare(y)
                    return c != .orderedSame ? c == .orderedAscending : a.i < b.i
                }
            }.map { $0.r }
        }
    }

    /// The fields the list can be sorted by: those the layers declare, first seen first, internal ones left out.
    static func sortableFields(_ fieldsByLayer: [String?], limit: Int = 12) -> [(name: String, label: String)] {
        var seen = Set<String>()
        var out: [(name: String, label: String)] = []
        for fj in fieldsByLayer {
            for d in declaredFields(fj) where !d.name.hasPrefix("_") && seen.insert(d.name).inserted { out.append(d) }
        }
        return Array(out.prefix(limit))
    }

    /// Rows grouped by layer, the groups in `layerOrder` and the rows inside each keeping their order.
    static func grouped(_ records: [ViewRecord], layerOrder: [String]) -> [(layerId: String, records: [ViewRecord])] {
        var by: [String: [ViewRecord]] = [:]
        var firstSeen: [String] = []
        for r in records {
            if by[r.layerId] == nil { firstSeen.append(r.layerId) }
            by[r.layerId, default: []].append(r)
        }
        let known = layerOrder.filter { by[$0] != nil }
        let rest = firstSeen.filter { !layerOrder.contains($0) }
        return (known + rest).map { (layerId: $0, records: by[$0] ?? []) }
    }

    /// Straight line metres between two positions.
    static func metres(_ a: LatLon, _ b: LatLon) -> Double { Navigation.distanceMetres(a, b) }
}
