// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What this account may do on one layer through a collection (`GET /api/items/{id}/field-access`): the portal works it out
/// from the layer's sharing and the collection's, by the same rules its write routes use.
struct LayerFieldAccess: Codable, Equatable {
    var dataLayerId: String
    var layerKey: String
    var canAdd: Bool
    var canEdit: Bool
    var canDelete: Bool
    /// Whose records Edit and Delete reach: "all" or only the caller's "own".
    var editRows: String

    var ownRowsOnly: Bool { editRows != "all" }
}

struct CollectionFieldAccess: Codable, Equatable {
    var layers: [LayerFieldAccess]

    func entry(dataLayerId: String, layerKey: String) -> LayerFieldAccess? {
        layers.first { $0.dataLayerId == dataLayerId && $0.layerKey == layerKey }
    }

    /// The `form` table key a collection's access is kept under.
    static func key(_ collectionId: String) -> String { "field-access:" + collectionId }

    static func decode(_ record: FormRecord?) -> CollectionFieldAccess? {
        guard let record else { return nil }
        return try? JSONDecoder().decode(CollectionFieldAccess.self, from: Data(record.schemaJson.utf8))
    }

    var encoded: String { (try? String(data: JSONEncoder().encode(self), encoding: .utf8)) ?? "{\"layers\":[]}" }
}
