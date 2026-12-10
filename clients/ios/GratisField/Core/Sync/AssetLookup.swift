// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One feature a scanned code belongs to.
struct AssetHit: Identifiable, Equatable {
    var dataLayerId: String
    var layerKey: String
    var globalId: String
    var layerLabel: String
    /// A name for the feature in a list, or the layer's name when nothing in it reads as one.
    var title: String
    /// Where to zoom to: the point, or the middle of a line or polygon's vertices. Nil for a table row.
    var lat: Double?
    var lon: Double?

    var id: String { "\(dataLayerId)/\(layerKey)/\(globalId)" }
}

/// What a scan found in the collection on the map.
enum LookupResult: Equatable {
    case found([AssetHit])
    /// Downloaded, but nothing carries this code.
    case notFound
    /// The collection is not on the phone and the portal cannot be asked.
    case notDownloaded
    /// The collection is looked up on the portal, and the portal did not answer.
    case unavailable
}

/// Scan to find (Android `AssetLookup`): a code read from an asset tag is matched against the barcode questions of the
/// collection's forms, over the copy on the phone with its unsent edits laid over, so it works with no signal. A
/// collection drawn live asks the portal. The matching rules are pure so they can be tested without a database.
enum AssetLookup {
    /// The ids of a form schema's barcode questions, including those in plain groups; a repeating group's are left out
    /// (many values per record).
    static func barcodeQuestionIds(_ schema: [String: JSONValue]) -> [String] {
        var out: [String] = []
        func walk(_ list: [JSONValue]) {
            for el in list {
                guard let q = el.objectValue else { continue }
                let id = q["id"]?.stringValue
                var repeating = false
                if let r = q["repeat"] {
                    switch r {
                    case .null: repeating = false
                    case .bool(let b): repeating = b
                    case .string(let s): repeating = s != "false"
                    default: repeating = true
                    }
                }
                if q["type"]?.stringValue == "barcode", let id { out.append(id) }
                if !repeating, let children = q["children"]?.arrayValue { walk(children) }
            }
        }
        if let questions = schema["questions"]?.arrayValue { walk(questions) }
        return out
    }

    /// Whether a stored value is the scanned code. Ignores spaces at the ends and letter case (labels are typed by hand
    /// as often as scanned), and treats a UPC-A code and its EAN-13 form (the same digits behind a leading zero) as one,
    /// because scanners disagree about which of the two they report.
    static func same(_ stored: String, _ scanned: String) -> Bool {
        let a = stored.trimmingCharacters(in: .whitespacesAndNewlines)
        let b = scanned.trimmingCharacters(in: .whitespacesAndNewlines)
        if a.isEmpty || b.isEmpty { return false }
        if a.caseInsensitiveCompare(b) == .orderedSame { return true }
        func digits(_ s: String) -> Bool { s.allSatisfy { $0 >= "0" && $0 <= "9" } }
        if digits(a), digits(b) {
            if a.count == 13, b.count == 12, a.hasPrefix("0"), String(a.dropFirst()) == b { return true }
            if b.count == 13, a.count == 12, b.hasPrefix("0"), String(b.dropFirst()) == a { return true }
        }
        return false
    }

    /// Whether `properties` hold `scanned` in any of the barcode `questionIds`.
    static func matches(_ properties: [String: JSONValue], questionIds: [String], scanned: String) -> Bool {
        questionIds.contains { id in
            guard let v = properties[id] else { return false }
            switch v {
            case .string(let s): return same(s, scanned)
            case .number(let n): return same(JSONValue.number(n).jsonString, scanned)
            default: return false
            }
        }
    }

    /// The middle of a geometry's vertices, or nil with none.
    static func center(_ geometry: JSONValue?) -> (lat: Double, lon: Double)? {
        guard let vertices = VertexEdit.of(geometry)?.vertices, !vertices.isEmpty else { return nil }
        return (vertices.map(\.lat).reduce(0, +) / Double(vertices.count), vertices.map(\.lon).reduce(0, +) / Double(vertices.count))
    }

    /// The text to look for in stored JSON before the exact check. A 13-digit code with a leading zero is also how a
    /// UPC-A code can be reported, so it is searched without the zero: that finds the record whichever form it stores.
    static func searchText(_ code: String) -> String {
        if code.count == 13, code.allSatisfy({ $0 >= "0" && $0 <= "9" }), code.hasPrefix("0") { return String(code.dropFirst()) }
        return code
    }

    /// Whether the quick text prefilter on stored JSON can be trusted for `code`: JSON writes a quote, a backslash or a
    /// control character differently from the code itself, so such a code reads every row.
    static func canPrefilter(_ code: String) -> Bool {
        code.unicodeScalars.allSatisfy { $0 != "\"" && $0 != "\\" && $0.value >= 0x20 && $0.value <= 0x7e }
    }

    /// One feature of a portal search answer, as a feature JSON the matching code reads.
    struct LiveResult: Equatable {
        var globalId: String
        var feature: JSONValue
    }

    /// The features in a `features-search` answer: `results[]` with `id`, `properties` and `point` (`[lon, lat]`).
    static func liveResults(_ body: Data) -> [LiveResult] {
        guard let text = String(data: body, encoding: .utf8), let root = JSONValue.parse(text),
              let results = root["results"]?.arrayValue else { return [] }
        return results.compactMap { el in
            guard let o = el.objectValue, let id = o["id"]?.stringValue, let props = o["properties"] else { return nil }
            var geometry: JSONValue = .null
            if let point = o["point"]?.arrayValue, point.count == 2 {
                geometry = .object(["type": .string("Point"), "coordinates": .array(point)])
            }
            return LiveResult(globalId: id, feature: .object(["type": .string("Feature"), "geometry": geometry, "properties": props]))
        }
    }

    /// The portal's search for one sublayer: `features-search` with the barcode questions as fields. Throws when the
    /// portal cannot answer.
    typealias LiveSearch = (_ dataLayerId: String, _ layerKey: String, _ code: String, _ fields: [String], _ collectionId: String) async throws -> Data

    /// Look `scanned` up in the collection. `live` is true for a collection with no copy of its records on the phone
    /// (drawn live): the portal is asked instead, when it can be reached.
    static func find(db: FieldDatabase, scope: AccountScope?, collectionId: String, scanned: String, online: Bool,
                     layerNames: [String: String] = [:], search: LiveSearch?) async -> LookupResult {
        let code = scanned.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let scope, let collection = try? await db.collection(id: collectionId), scope.ownsCollection(collection) else { return .notDownloaded }
        let layers = (try? await db.layers(collectionId: collectionId)) ?? []
        let live = collection.downloadedAt == nil
        if live && (search == nil || !online || layers.isEmpty) { return .notDownloaded }
        let queue = ((try? await db.queuedRows(collectionId: collectionId)) ?? []).filter { scope.ownsQueueRow($0) }
        var hits: [AssetHit] = []
        for layer in layers {
            guard let formId = layer.boundFormItemId, let form = try? await db.form(id: formId),
                  case .object(let schema)? = JSONValue.parse(form.schemaJson) else { continue }
            let ids = barcodeQuestionIds(schema)
            if ids.isEmpty { continue }
            let layerName = layerNames["\(layer.dataLayerId)/\(layer.layerKey)"] ?? layer.label
            let rows = queue.filter { $0.dataLayerId == layer.dataLayerId && $0.layerKey == layer.layerKey }
            let rowsByFeature = Dictionary(grouping: rows, by: \.globalId)
            var seen = Set<String>()

            func consider(_ feature: JSONValue?, _ globalId: String) {
                guard let feature, seen.insert(globalId).inserted else { return }
                var props = feature["properties"]?.objectValue ?? [:]
                var geometry = feature["geometry"]
                for row in (rowsByFeature[globalId] ?? []).sorted(by: { $0.queuedAt < $1.queuedAt }) {
                    // A delete hides it.
                    if row.op == "delete" { return }
                    if let changed = row.propertiesJson.flatMap({ JSONValue.parse($0) })?.objectValue { for (k, v) in changed { props[k] = v } }
                    if let g = row.geometryJson.flatMap({ JSONValue.parse($0) }) { geometry = g }
                }
                guard matches(props, questionIds: ids, scanned: code) else { return }
                let at = center(geometry)
                let order = FeatureDetails.order(fieldsJson: layer.fieldsJson, properties: props)
                let name: String = FeatureDetails.title(properties: props, order: order) ?? layerName
                hits.append(AssetHit(dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, globalId: globalId, layerLabel: layerName,
                                     title: name, lat: at?.lat, lon: at?.lon))
            }

            if live, let search {
                let body: Data
                do { body = try await search(layer.dataLayerId, layer.layerKey, code, ids, collectionId) } catch { return .unavailable }
                for hit in liveResults(body) { consider(hit.feature, hit.globalId) }
            } else {
                let cached: [FeatureRecord]
                if canPrefilter(code) {
                    cached = (try? await db.features(collectionId: collectionId, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey,
                                                     mentioning: searchText(code), orGlobalIds: Array(rowsByFeature.keys))) ?? []
                } else {
                    cached = (try? await db.features(collectionId: collectionId, dataLayerId: layer.dataLayerId, layerKey: layer.layerKey)) ?? []
                }
                for row in cached { consider(JSONValue.parse(row.featureJson), row.globalId) }
            }
            // A feature this phone added, or whose code it just changed, may be only in the queue.
            for (globalId, featureRows) in rowsByFeature where !seen.contains(globalId) {
                guard let insert = featureRows.first(where: { $0.op == "insert" && $0.syncStatus != "rejected" }) else { continue }
                var feature: [String: JSONValue] = ["type": .string("Feature"), "properties": .object([:])]
                if let g = insert.geometryJson.flatMap({ JSONValue.parse($0) }) { feature["geometry"] = g }
                consider(.object(feature), globalId)
            }
        }
        if hits.isEmpty { return .notFound }
        return .found(hits.sorted { ($0.layerLabel, $0.title) < ($1.layerLabel, $1.title) })
    }
}
