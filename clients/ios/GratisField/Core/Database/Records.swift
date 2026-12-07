// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import GRDB

/// The tables the Android app keeps in Room (`core/database` Entities.kt), with
/// the same names and columns, so a support person reading either database
/// finds the same shapes and the same words.

/// A data_collection the device has taken offline, plus what was fetched with it.
struct CollectionRecord: Codable, Equatable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "collection"
    var id: String
    var title: String
    var mapId: String
    /// The item's `data` as sent, for the fields not modelled here.
    var dataJson: String
    var downloadedAt: String?
    /// The account (token `sub`) that downloaded this copy, and the portal it came from. A cached
    /// collection is shown only to that account on that portal, so the next person on a shared
    /// device does not see the previous user's records.
    var ownerUserId: String?
    var portal: String?
}

/// One editable sublayer of a collection: the (dataLayerId, layerKey) pair the
/// queue and the feature cache key on, with the schema snapshot `schemaHash`
/// was computed from.
struct LayerRecord: Codable, Equatable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "layer"
    var collectionId: String
    var dataLayerId: String
    var layerKey: String
    var label: String
    /// GeoJSON geometry type, or nil for a table sublayer.
    var geometryType: String?
    /// `FeatureField[]` as JSON, the input to `feature.validate`.
    var fieldsJson: String
    var schemaHash: String
    var editingPolicy: String
    var addable: Bool
    var boundFormItemId: String?
    /// Layer observation-log cursor for incremental refresh (`GET .../delta?since=N`).
    var syncVersion: Int64?
    /// The box `[west, south, east, north]` the cached features were limited to, as JSON, or nil for the whole layer.
    var syncBboxJson: String?
    /// False only when the layer's schema says `attachmentsEnabled: false`; the server refuses uploads then.
    var attachmentsEnabled: Bool = true
}

/// A cached feature. `featureJson` is the GeoJSON Feature verbatim.
struct FeatureRecord: Codable, Equatable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "feature"
    var collectionId: String
    var dataLayerId: String
    var layerKey: String
    var globalId: String
    var featureJson: String
    var cachedAt: String
}

/// A bound form's schema, fetched with the collection.
struct FormRecord: Codable, Equatable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "form"
    var id: String
    var schemaJson: String
    var requiredEngineVersion: Int?
    var cachedAt: String
}

/// The account the device is working for right now: the signed-in user's token
/// `sub` and the portal they signed in to. The database keeps every user's rows
/// on a shared device, so every screen that lists or acts on cached collections
/// goes through this. A user id is only unique within one portal's identity
/// provider, so both have to match.
struct AccountScope: Equatable {
    let userId: String
    let portal: String

    init(userId: String, portal: String) {
        self.userId = userId
        self.portal = Self.portalKey(portal)
    }

    /// A cached collection is this account's only when this account downloaded it on
    /// this portal. A row with no owner belongs to nobody until a download claims it.
    func ownsCollection(_ row: CollectionRecord) -> Bool {
        row.ownerUserId == userId && row.portal == portal
    }

    /// A draft is this account's only when it started it, on this portal.
    func ownsDraft(_ row: DraftRecord) -> Bool {
        row.ownerUserId == userId && row.portal == portal
    }

    /// The key stored in the `portal` columns for an API base URL.
    static func portalKey(_ apiBaseUrl: String) -> String {
        apiBaseUrl.trimmingCharacters(in: .whitespacesAndNewlines).trimmingTrailingSlashes()
    }
}

/// An in-progress form response (Android `draft`). The record's place and the fix it was placed with are kept
/// so a draft reopens on the spot it was started at. A draft with no place cannot be submitted.
struct DraftRecord: Codable, Equatable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "draft"
    var id: String
    var collectionId: String
    var formId: String
    var layerKey: String?
    var dataLayerId: String?
    /// The form response object as JSON text.
    var responseJson: String
    var updatedAt: String
    var ownerUserId: String?
    var portal: String?
    var geometryJson: String?
    /// The device fix the record was placed with (the engine's JSON shape), when it was placed by GPS.
    var gpsFixJson: String?
}

/// A queued edit (Android `queue`, the web's `QueueRecord`). `syncStatus` is pending, syncing, synced, failed or
/// rejected. `mayHaveReachedServer` is set once a drain has claimed the row: from then on nothing folds into it.
struct QueueRecord: Codable, Equatable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "queue"
    var id: String
    var collectionId: String
    /// insert, update or delete.
    var op: String
    var dataLayerId: String
    var layerKey: String
    var globalId: String
    var geometryJson: String?
    var propertiesJson: String?
    var queuedAt: String
    var schemaHash: String
    var syncStatus: String
    var failureJson: String?
    var lastAttemptAt: String?
    var retryCount: Int?
    var ownerUserId: String?
    var baseObservationId: String?
    var conflictCurrentJson: String?
    var portal: String?
    var mayHaveReachedServer: Bool = false
}

/// A prepared basemap package on disk (Android `offline_package`).
struct OfflinePackageRecord: Codable, Equatable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "offline_package"
    var collectionId: String
    var areaId: String
    var packageId: String
    var areaName: String
    /// The .pmtiles file, relative to `FieldDatabase.supportDirectory()`. Never absolute: the app
    /// container's path changes with every app update, which would orphan the file.
    var filePath: String
    var sizeBytes: Int64
    var downloadedAt: String

    func fileURL(in supportDir: URL) -> URL { supportDir.appendingPathComponent(filePath) }
}

/// A file captured on the phone and not yet sent (Android `blob`). `state` is held (the form is still open),
/// pending, uploading, failed, rejected, or insert-sent (a form photo an insert attempt took with it).
struct BlobRecord: Codable, Equatable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "blob"
    var id: String
    var collectionId: String
    var dataLayerId: String
    var layerKey: String
    var globalId: String
    /// The form question it answers, nil for a layer attachment.
    var fieldKey: String?
    var fileName: String
    var mimeType: String
    var sizeBytes: Int64
    var capturedAt: String
    var ownerUserId: String?
    var portal: String?
    var state: String = BlobStates.held
    var retryCount: Int = 0
    var lastAttemptAt: String?
    var storageKey: String?
    var storageUrl: String?
    var failureJson: String?
    var storedAt: String?
}

enum BlobStates {
    static let held = "held"
    static let pending = "pending"
    static let uploading = "uploading"
    static let failed = "failed"
    static let rejected = "rejected"
    static let insertSent = "insert-sent"
}
