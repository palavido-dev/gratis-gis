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
    /// The collection sets an own-edit window ("no edits once submitted" or a period). The portal only names it when
    /// one is set. Any window can refuse an edit of the person's own record.
    var hasOwnEditWindow = false
    /// The portal adds photos to a record this person created whatever the collection allows (add-only, own-edit
    /// window): `PATCH .../features/{id}/photos`. Portals that predate it do not say so.
    var photosAfterRecord = false

    init(layers: [LayerFieldAccess], hasOwnEditWindow: Bool = false, photosAfterRecord: Bool = false) {
        self.layers = layers
        self.hasOwnEditWindow = hasOwnEditWindow
        self.photosAfterRecord = photosAfterRecord
    }

    private enum CodingKeys: String, CodingKey { case layers, hasOwnEditWindow, photosAfterRecord, ownEditWindow }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        layers = try c.decode([LayerFieldAccess].self, forKey: .layers)
        // The portal names `ownEditWindow` (null means "no edits once submitted") only when one is set; a copy kept on
        // this phone carries the answer as `hasOwnEditWindow`.
        hasOwnEditWindow = try c.decodeIfPresent(Bool.self, forKey: .hasOwnEditWindow) ?? c.contains(.ownEditWindow)
        photosAfterRecord = try c.decodeIfPresent(Bool.self, forKey: .photosAfterRecord) ?? false
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(layers, forKey: .layers)
        try c.encode(hasOwnEditWindow, forKey: .hasOwnEditWindow)
        try c.encode(photosAfterRecord, forKey: .photosAfterRecord)
    }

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
