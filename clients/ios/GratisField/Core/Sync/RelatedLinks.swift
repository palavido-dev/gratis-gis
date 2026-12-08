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
                                   onParentDelete: rule == "block" ? "block" : rule == "keep" ? "keep" : "delete"))
        }
        return out
    }

    /// The related tables whose records go with a deleted feature of `layerKey`: every rule but `keep`. A `block` table
    /// is included too, since its records stop the delete.
    static func cascadesFrom(_ links: [RelatedLink], dataLayerId: String, layerKey: String) -> [RelatedLink] {
        links.filter { $0.dataLayerId == dataLayerId && $0.parentLayerKey == layerKey && $0.onParentDelete != "keep" }
    }

    static func encode(_ links: [RelatedLink]) -> String { (try? String(data: JSONEncoder().encode(links), encoding: .utf8)) ?? "[]" }

    /// The links stored for a collection by its last download or provision; nil when none were ever stored (an older
    /// download), which is not the same as none.
    static func decode(_ record: FormRecord?) -> [RelatedLink]? {
        guard let record, let data = record.schemaJson.data(using: .utf8) else { return nil }
        return try? JSONDecoder().decode([RelatedLink].self, from: data)
    }
}
