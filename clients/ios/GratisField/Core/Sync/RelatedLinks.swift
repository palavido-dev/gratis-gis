// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Related records: a parent feature with many child records (a site with its sampling visits). A related table is a
/// sublayer of the same data layer whose `parentFkColumn` holds the parent's global id and whose `parentLayerId` names
/// the parent sublayer. Port of Android's `RelatedLink`; keep the two in step. Only the part that decides what to offer
/// is here: the records themselves come with their own slice.
struct RelatedLink: Codable, Equatable {
    var dataLayerId: String
    /// The related (child) sublayer.
    var childLayerKey: String
    /// The sublayer whose features the child records belong to.
    var parentLayerKey: String
    var fkColumn: String
    var recordName: String
    var label: String
    /// `delete` (default, after a warning), `block` or `keep`.
    var onParentDelete: String = "delete"
    /// Newest first by this field, else by created time.
    var sortField: String?
    /// Shown under each record's title.
    var summaryField: String?
    /// The child has no shape.
    var isTable: Bool = true

    init(dataLayerId: String, childLayerKey: String, parentLayerKey: String, fkColumn: String, recordName: String, label: String,
         onParentDelete: String = "delete", sortField: String? = nil, summaryField: String? = nil, isTable: Bool = true) {
        self.dataLayerId = dataLayerId
        self.childLayerKey = childLayerKey
        self.parentLayerKey = parentLayerKey
        self.fkColumn = fkColumn
        self.recordName = recordName
        self.label = label
        self.onParentDelete = onParentDelete
        self.sortField = sortField
        self.summaryField = summaryField
        self.isTable = isTable
    }

    /// Links stored before the sort and summary fields existed have neither key.
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        dataLayerId = try c.decode(String.self, forKey: .dataLayerId)
        childLayerKey = try c.decode(String.self, forKey: .childLayerKey)
        parentLayerKey = try c.decode(String.self, forKey: .parentLayerKey)
        fkColumn = try c.decode(String.self, forKey: .fkColumn)
        recordName = try c.decode(String.self, forKey: .recordName)
        label = try c.decode(String.self, forKey: .label)
        onParentDelete = try c.decodeIfPresent(String.self, forKey: .onParentDelete) ?? "delete"
        sortField = try c.decodeIfPresent(String.self, forKey: .sortField)
        summaryField = try c.decodeIfPresent(String.self, forKey: .summaryField)
        isTable = try c.decodeIfPresent(Bool.self, forKey: .isTable) ?? true
    }

    enum CodingKeys: String, CodingKey {
        case dataLayerId, childLayerKey, parentLayerKey, fkColumn, recordName, label, onParentDelete, sortField, summaryField, isTable
    }
}

enum RelatedLinks {
    /// The `form` table key a collection's links are kept under (the same key Android uses).
    static func key(_ collectionId: String) -> String { "related:" + collectionId }

    private static let column = try? NSRegularExpression(pattern: "^[a-zA-Z_][a-zA-Z0-9_]*$")

    private static func text(_ v: JSONValue?) -> String? {
        guard case .string(let s)? = v else { return nil }
        let t = s.trimmingCharacters(in: .whitespacesAndNewlines)
        return t.isEmpty ? nil : t
    }

    /// Every related table in one data layer's `layers` array. An older layer carries only `parentFkColumn`: with
    /// exactly one spatial layer in the item the parent can only be that one; with several there is no telling which,
    /// and the layer is treated as unlinked.
    static func fromDataLayer(dataLayerId: String, sublayers: [JSONValue]) -> [RelatedLink] {
        let ids = Set(sublayers.compactMap { text($0["id"]) })
        let spatial = sublayers.filter { text($0["geometryType"]) != nil }
        var out: [RelatedLink] = []
        for l in sublayers {
            guard let id = text(l["id"]), let fk = text(l["parentFkColumn"]),
                  column?.firstMatch(in: fk, range: NSRange(fk.startIndex..., in: fk)) != nil else { continue }
            let single = spatial.count == 1 ? text(spatial[0]["id"]) : nil
            guard let parent = text(l["parentLayerId"]) ?? single, parent != id, ids.contains(parent) else { continue }
            let label = text(l["label"]) ?? id
            let rule = text(l["onParentDelete"])
            out.append(RelatedLink(dataLayerId: dataLayerId, childLayerKey: id, parentLayerKey: parent, fkColumn: fk,
                                   recordName: text(l["recordName"]) ?? label, label: label,
                                   onParentDelete: rule == "block" ? "block" : rule == "keep" ? "keep" : "delete",
                                   sortField: text(l["relatedSortField"]), summaryField: text(l["relatedSummaryField"]),
                                   isTable: text(l["geometryType"]) == nil))
        }
        return out
    }

    /// The related tables whose records go with a deleted feature of `layerKey`: every rule but `keep`. A `block` table
    /// is included too, since its records stop the delete.
    static func cascadesFrom(_ links: [RelatedLink], dataLayerId: String, layerKey: String) -> [RelatedLink] {
        links.filter { $0.dataLayerId == dataLayerId && $0.parentLayerKey == layerKey && $0.onParentDelete != "keep" }
    }

    /// The related tables under `parentLayerKey` of a data layer, in layer order.
    static func childrenOf(_ links: [RelatedLink], dataLayerId: String, parentLayerKey: String) -> [RelatedLink] {
        links.filter { $0.dataLayerId == dataLayerId && $0.parentLayerKey == parentLayerKey }
    }

    /// The link that makes `layerKey` a related table, nil when it is not one.
    static func parentLinkOf(_ links: [RelatedLink], dataLayerId: String, layerKey: String) -> RelatedLink? {
        links.first { $0.dataLayerId == dataLayerId && $0.childLayerKey == layerKey }
    }

    /// A parent key in the one spelling the server stores: trimmed, braces stripped and lowercased when it is a GUID
    /// (ArcGIS writes `{ABC-...}`). Anything else is left as it is.
    static func normalizeKey(_ value: String) -> String {
        var bare = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if bare.hasPrefix("{") && bare.hasSuffix("}") && bare.count >= 2 { bare = String(bare.dropFirst().dropLast()) }
        return bare.count == 36 && FeatureDetails.isGuid(bare) ? bare.lowercased() : value
    }

    /// True when `properties` point at `parentId` through `link`.
    static func belongsTo(_ properties: [String: JSONValue], link: RelatedLink, parentId: String) -> Bool {
        guard case .string(let v)? = properties[link.fkColumn] else { return false }
        return normalizeKey(v) == normalizeKey(parentId)
    }

    /// The text a search for a parent's records looks for in stored JSON: the server's spelling, braces gone.
    static func searchText(_ parentId: String) -> String {
        var t = normalizeKey(parentId).trimmingCharacters(in: .whitespaces)
        if t.hasPrefix("{") && t.hasSuffix("}") && t.count >= 2 { t = String(t.dropFirst().dropLast()) }
        return t
    }

    static func encode(_ links: [RelatedLink]) -> String { (try? String(data: JSONEncoder().encode(links), encoding: .utf8)) ?? "[]" }

    /// The links stored for a collection by its last download or provision; nil when none were ever stored (an older
    /// download), which is not the same as none.
    static func decode(_ record: FormRecord?) -> [RelatedLink]? {
        guard let record, let data = record.schemaJson.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode([RelatedLink].self, from: data)
    }
}

/// Where a new related point starts, the same rule as Android and the web field app: the fresh GPS fix, else the
/// parent's own spot (its first vertex). Nil when there is neither, so the caller can say it is waiting for a fix.
enum RelatedPlacement {
    /// A fix older than this is not a position to place a record at.
    static let staleAfterMs: Int64 = 10_000

    static func start(fix: GpsFix?, granted: Bool, nowElapsedMs: Int64, parentGeometry: JSONValue?) -> (geometry: JSONValue, fix: GpsFix?)? {
        if granted, let fix, fix.ageMs(nowElapsedMs) <= staleAfterMs {
            return (point(lon: fix.lon, lat: fix.lat), fix)
        }
        guard let first = firstVertex(parentGeometry) else { return nil }
        return (point(lon: first.lon, lat: first.lat), nil)
    }

    static func point(lon: Double, lat: Double) -> JSONValue {
        .object(["type": .string("Point"), "coordinates": .array([.number(lon), .number(lat)])])
    }

    /// The first position of a GeoJSON geometry of any type.
    static func firstVertex(_ geometry: JSONValue?) -> (lon: Double, lat: Double)? {
        guard case .object(let o)? = geometry, let coordinates = o["coordinates"] else { return nil }
        return firstPosition(coordinates)
    }

    private static func firstPosition(_ v: JSONValue) -> (lon: Double, lat: Double)? {
        guard case .array(let items) = v else { return nil }
        if items.count >= 2, case .number(let lon) = items[0], case .number(let lat) = items[1] { return (lon, lat) }
        for item in items { if let p = firstPosition(item) { return p } }
        return nil
    }
}
