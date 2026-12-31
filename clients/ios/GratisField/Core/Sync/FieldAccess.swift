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

    /// The `form` table key an entry kept before access was stored per person is under. Such an entry was written by
    /// whoever downloaded the collection last, so it is read only for that person.
    static func key(_ collectionId: String) -> String { "field-access:" + collectionId }

    /// The key one person's access to a collection is kept under on one portal (the same key Android uses).
    static func key(_ collectionId: String, scope: AccountScope) -> String {
        "field-access:\(scope.userId):\(scope.portal):\(collectionId)"
    }

    /// The access `scope` was given for `collectionId` by its last download; nil when none was stored for this person (or
    /// nobody is signed in), so what another person on the phone was allowed is never applied to this one.
    static func load(db: FieldDatabase, collectionId: String, scope: AccountScope?) async -> CollectionFieldAccess? {
        guard let scope else { return nil }
        if let own = decode(try? await db.form(id: key(collectionId, scope: scope))) { return own }
        // An entry from before access was kept per person is this person's only when they downloaded the collection.
        guard let row = try? await db.collection(id: collectionId), scope.ownsCollection(row) else { return nil }
        return decode(try? await db.form(id: key(collectionId)))
    }

    static func decode(_ record: FormRecord?) -> CollectionFieldAccess? {
        guard let record else { return nil }
        return try? JSONDecoder().decode(CollectionFieldAccess.self, from: Data(record.schemaJson.utf8))
    }

    /// `layers` as this person sees them: Add is off wherever the portal said this account may not add. The layer's own
    /// setting (from the download) is never changed, so another person on the phone keeps Add, and Add is back as soon as a
    /// later answer allows it. A layer the answer does not name keeps its own setting.
    func lowerAdd(_ layers: [LayerRecord]) -> [LayerRecord] {
        layers.map { layer in
            guard layer.addable, let entry = entry(dataLayerId: layer.dataLayerId, layerKey: layer.layerKey), !entry.canAdd else { return layer }
            var lowered = layer
            lowered.addable = false
            return lowered
        }
    }

    /// `layers` with this person's Add right laid over them; unchanged when no access is kept for them.
    static func lowerAdd(db: FieldDatabase, collectionId: String, scope: AccountScope?, layers: [LayerRecord]) async -> [LayerRecord] {
        if layers.isEmpty { return layers }
        return await load(db: db, collectionId: collectionId, scope: scope)?.lowerAdd(layers) ?? layers
    }

    var encoded: String { (try? String(data: JSONEncoder().encode(self), encoding: .utf8)) ?? "{\"layers\":[]}" }
}
