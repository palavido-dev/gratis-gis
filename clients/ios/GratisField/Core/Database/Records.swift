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
    /// For a table under an area-limited share: the hash of the parent ids the server last said this reader can
    /// see. A delta cannot show a parent entering or leaving the area, so a different value from the server means
    /// the table is pulled in full again. Nil for every other layer.
    var syncClipFingerprint: String?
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

    /// Whether this account's own downloaded copy of the collection is on the phone. Cached records and what is derived
    /// from them (the parents a new record can link to) are read only then, because the cache is keyed by collection and
    /// holds whatever the last person to download it pulled.
    func hasDownloadedCopy(_ row: CollectionRecord?) -> Bool {
        guard let row else { return false }
        return row.downloadedAt != nil && ownsCollection(row)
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
    /// What the Outbox calls this change, from the whole record when it was queued. Nil when nothing names it.
    var label: String?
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

    /// A file the person took out of a form while a drain was sending it: never sent again, and the sweep deletes it.
    static let removed = "removed"

    /// The reason code of a file taken for an entry the record no longer holds. Only the two paths that really strand a file set
    /// it; a file that merely failed to upload (poor signal) carries another reason and is retried as usual. No schema change.
    static let entryGone = "sync.entryGone"

    /// Whether a file has no place left in its record. Such a file is never sent and never deleted on its own.
    static func isStranded(state: String, failureJson: String?) -> Bool { state == failed && (failureJson?.contains("\"\(entryGone)\"") ?? false) }

    /// The queue's status word for a file's state, nil for a file nothing may send yet (held, or an insert's own).
    static func engineStatus(_ state: String) -> String? {
        switch state {
        case pending: return "pending"
        case uploading: return "syncing"
        case failed: return "failed"
        case rejected: return "rejected"
        default: return nil
        }
    }
}

/// A layer attachment the person deleted, waiting to be deleted on the portal (Android `attachment_delete`). `id` is the
/// portal's attachment id. `state` uses the blob words: pending, uploading, failed, rejected (refused for good).
struct AttachmentDeleteRecord: Codable, Equatable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "attachment_delete"
    var id: String
    var collectionId: String
    var dataLayerId: String
    var layerKey: String
    var globalId: String
    var fileName: String
    var mimeType: String
    var queuedAt: String
    var ownerUserId: String?
    var portal: String?
    var state: String = BlobStates.pending
    var retryCount: Int = 0
    var lastAttemptAt: String?
    var failureJson: String?
}

/// One thing this phone saved, kept after it is sent (Android `submission`). `id` is
/// `collectionId|dataLayerId|layerKey|globalId`, so saving the same feature again updates its row.
struct SubmissionRecord: Codable, Equatable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "submission"
    var id: String
    var collectionId: String
    var dataLayerId: String
    var layerKey: String
    var globalId: String
    /// insert, update or delete: what the person did first.
    var op: String
    /// ISO 8601, UTC: when it was last saved.
    var at: String
    var lat: Double?
    var lon: Double?
    var ownerUserId: String?
    var portal: String?

    static let keepDays = 30

    static func idOf(_ collectionId: String, _ dataLayerId: String, _ layerKey: String, _ globalId: String) -> String {
        "\(collectionId)|\(dataLayerId)|\(layerKey)|\(globalId)"
    }

    /// (lat, lon) of the middle of the box around a GeoJSON geometry's coordinates, nil for none.
    static func centre(of geometry: JSONValue?) -> (lat: Double, lon: Double)? {
        guard let coordinates = geometry?["coordinates"] else { return nil }
        var w = Double.infinity, s = Double.infinity, e = -Double.infinity, n = -Double.infinity
        func visit(_ el: JSONValue) {
            guard case .array(let items) = el else { return }
            if case .number? = items.first {
                guard items.count >= 2, case .number(let lon) = items[0], case .number(let lat) = items[1] else { return }
                w = min(w, lon); e = max(e, lon); s = min(s, lat); n = max(n, lat)
            } else {
                items.forEach(visit)
            }
        }
        visit(coordinates)
        return w.isFinite && s.isFinite ? ((s + n) / 2, (w + e) / 2) : nil
    }

    /// Photos added to a record that exists, with no edit to its answers (so no queue row to log): listed as a photo
    /// update, unless the record is already listed for something else this phone did to it.
    static func photosAdded(collectionId: String, dataLayerId: String, layerKey: String, globalId: String, scope: AccountScope,
                            in db: Database, now: Date = Date()) throws {
        let id = idOf(collectionId, dataLayerId, layerKey, globalId)
        let before = try SubmissionRecord.fetchOne(db, key: id)
        try SubmissionRecord(
            id: id, collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: globalId,
            op: before?.op ?? "photo", at: Self.stamp(now), lat: before?.lat, lon: before?.lon,
            ownerUserId: scope.userId, portal: scope.portal).save(db)
    }

    /// Remember a queued insert, and forget anything older than the keep window. Written in the queue's own
    /// transaction, so the log never disagrees with the queue.
    static func saved(_ row: QueueRecord, in db: Database, now: Date = Date()) throws {
        let id = idOf(row.collectionId, row.dataLayerId, row.layerKey, row.globalId)
        let before = try SubmissionRecord.fetchOne(db, key: id)
        let middle = Self.centre(of: row.geometryJson.flatMap { JSONValue.parse($0) })
        let at = Self.stamp(now)
        try SubmissionRecord(
            id: id, collectionId: row.collectionId, dataLayerId: row.dataLayerId, layerKey: row.layerKey, globalId: row.globalId,
            // An insert edited again is still an insert: it is new work.
            op: before?.op == "insert" && row.op == "update" ? "insert" : row.op, at: at,
            lat: middle?.lat ?? before?.lat, lon: middle?.lon ?? before?.lon, ownerUserId: row.ownerUserId, portal: row.portal).save(db)
        let cutoff = Self.stamp(now.addingTimeInterval(-Double(keepDays) * 86_400))
        try db.execute(sql: "DELETE FROM submission WHERE at < ?", arguments: [cutoff])
    }
}

extension SubmissionRecord {
    /// The time of an ISO stamp, with or without fractional seconds.
    static func stampDate(_ text: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.date(from: text) ?? ISO8601DateFormatter().date(from: text)
    }

    /// `2026-12-08T01:02:03.456Z`, which sorts as text.
    static func stamp(_ date: Date) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: date)
    }
}

extension AccountScope {
    func ownsSubmission(_ row: SubmissionRecord) -> Bool { row.ownerUserId == userId && row.portal == portal }
    func ownsQueueRow(_ row: QueueRecord) -> Bool { row.ownerUserId == userId && row.portal == portal }
    func ownsBlob(_ row: BlobRecord) -> Bool { row.ownerUserId == userId && row.portal == portal }
    func ownsAttachmentDelete(_ row: AttachmentDeleteRecord) -> Bool { row.ownerUserId == userId && row.portal == portal }
}

/// A recorded track (Android `track`): one walk with the track log switched on. Kept on the device; it leaves as a
/// GPX file. `endedAt` is nil while it is still recording.
struct TrackRecord: Codable, Equatable, FetchableRecord, PersistableRecord {
    static let databaseTableName = "track"
    var id: String
    var name: String
    /// ISO 8601, UTC.
    var startedAt: String
    var endedAt: String?
    var pointCount: Int = 0
    var distanceM: Double = 0
    /// Who recorded it and on which portal.
    var ownerUserId: String?
    var portal: String?
}

/// One position of a track (Android `track_point`). `source` is `device` or `external`.
struct TrackPointRecord: Codable, Equatable, FetchableRecord, MutablePersistableRecord {
    static let databaseTableName = "track_point"
    var id: Int64?
    var trackId: String
    var lat: Double
    var lon: Double
    var altitudeM: Double?
    var accuracyM: Double?
    var speedMps: Double?
    var fixAtMs: Int64
    var source: String

    mutating func didInsert(_ inserted: InsertionSuccess) { id = inserted.rowID }

    var point: TrackPoint {
        TrackPoint(lat: lat, lon: lon, altitudeM: altitudeM, accuracyM: accuracyM, speedMps: speedMps, fixAtMs: fixAtMs, source: source)
    }
}
