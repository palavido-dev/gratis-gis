// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One change in `GET /api/items/{id}/layers/{key}/delta`. Mirrors Android's LayerDeltaChange.
struct LayerDeltaChange: Decodable, Equatable {
    var observationId: String
    var entity: String
    var kind: String
    var syncVersion: Int64
    var txTime: String?
    var authorSub: String?
    var createdBy: String?
    var createdAt: String?
    var geometry: JSONValue?
    var properties: JSONValue?
}

/// `nextSince` / `nextAfter` are present when `truncated`: the next request sends them back as `since` and `after`.
struct LayerDeltaResponse: Decodable, Equatable {
    var syncVersion: Int64
    var since: Int64?
    var changes: [LayerDeltaChange] = []
    var truncated: Bool = false
    var nextSince: Int64?
    var nextAfter: String?
    /// Only for a table read through its parent features under an area-limited share: a hash of the
    /// parents the reader can see. A different value from the stored one means a parent moved into or out
    /// of the area, or the share's area changed, which a delta cannot show, so the table is pulled whole.
    var clipFingerprint: String?
    /// Only when the request asked for it (`access=fingerprint`): a hash of what this person may read of the layer now (an area
    /// limit, own rows only, the parents of an area-limited table). A delta only reports changed rows, so a row that left the
    /// person's reach never arrives as a delete; a different value from the stored one means read the layer whole.
    var accessFingerprint: String?

    private enum Keys: String, CodingKey { case syncVersion, since, changes, truncated, nextSince, nextAfter, clipFingerprint, accessFingerprint }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        syncVersion = try c.decode(Int64.self, forKey: .syncVersion)
        since = try c.decodeIfPresent(Int64.self, forKey: .since)
        changes = try c.decodeIfPresent([LayerDeltaChange].self, forKey: .changes) ?? []
        truncated = try c.decodeIfPresent(Bool.self, forKey: .truncated) ?? false
        nextSince = try c.decodeIfPresent(Int64.self, forKey: .nextSince)
        nextAfter = try c.decodeIfPresent(String.self, forKey: .nextAfter)
        clipFingerprint = try c.decodeIfPresent(String.self, forKey: .clipFingerprint)
        accessFingerprint = try c.decodeIfPresent(String.self, forKey: .accessFingerprint)
    }

    init(syncVersion: Int64, changes: [LayerDeltaChange] = [], truncated: Bool = false, nextSince: Int64? = nil, nextAfter: String? = nil,
         clipFingerprint: String? = nil, accessFingerprint: String? = nil) {
        self.clipFingerprint = clipFingerprint
        self.accessFingerprint = accessFingerprint
        self.syncVersion = syncVersion
        self.since = nil
        self.changes = changes
        self.truncated = truncated
        self.nextSince = nextSince
        self.nextAfter = nextAfter
    }
}

/// What `GET .../delta?since=0&limit=1` says about a layer's head.
struct LayerHead: Equatable {
    var syncVersion: Int64
    var clipFingerprint: String?
    var accessFingerprint: String?
}

/// `GET /api/items/{id}/offline-areas`.
struct OfflineAreasResponse: Decodable, Equatable {
    var areas: [OfflineAreaWithPackage]
}

struct OfflineAreaWithPackage: Decodable, Equatable {
    var area: OfflineArea
    var current: OfflinePackageSummary?
    var pending: OfflinePackageSummary?
    var lastFailure: OfflinePackageSummary?
    /// The area's other basemaps (imagery), one package each. Streets stay in `current`.
    var extras: [OfflinePackageSummary]?
}

struct OfflineArea: Decodable, Equatable {
    var id: String
    var name: String
    /// west, south, east, north.
    var bbox: [Double]
    var minZoom: Int
    var maxZoom: Int
    var refreshDays: Int?
    /// Other basemaps the owner built into this area.
    var basemapIds: [String]?
    /// True for an area this person chose on their own phone (listed only to them).
    var personal: Bool?
}

/// One map the person can save for a box: streets, or an imagery basemap. `POST .../offline-estimate`.
struct OfflineEstimateOption: Decodable, Equatable {
    /// The basemap item; nil for the default streets map.
    var basemapId: String?
    var name: String
    /// `vector` (streets) or `raster` (imagery).
    var kind: String?
    var allowed: Bool
    var reason: String?
    var tileCount: Int64?
    var estimatedBytes: Int64
    var overLimit: Bool
    /// The source has no tiles as deep as asked, so Close up gives no sharper imagery; nil from an older portal.
    var detailCapped: Bool?
}

struct OfflineEstimateResponse: Decodable, Equatable {
    var options: [OfflineEstimateOption]
    /// West, south, east, north the streets file has tiles for; nil when it covers everywhere or is not known.
    var coverage: [Double]?
}

struct OfflinePackageSummary: Decodable, Equatable {
    var id: String
    var areaId: String
    /// The basemap item this was built from; nil for the default streets map.
    var basemapId: String?
    var basemapName: String?
    /// `vector` (streets) or `raster` (imagery).
    var kind: String?
    var status: String
    var bbox: [Double]?
    var minZoom: Int?
    var maxZoom: Int?
    var tileCount: Int64?
    var sizeBytes: Int64?
    var error: String?
    /// Imagery tiles left blank because the tile service kept failing on them; nil from an older portal.
    var skippedTiles: Int?
    var createdAt: String?
    /// Tiles the portal has handled so far while it builds this map; nil until it reports any (or from an older portal).
    var tilesDone: Int64?
}

/// An offline area can hold more than one package: the default streets map and one per imagery basemap the
/// owner chose. The device keeps each in its own row, keyed by a synthetic area id so the database needs no
/// change: streets keep the plain area id, an imagery package is `areaId@@basemapId`. Mirrors Android's
/// `OfflinePackageKeys`.
enum OfflinePackageKeys {
    private static let separator = "@@"

    static func key(areaId: String, basemapId: String?) -> String {
        guard let basemapId, !basemapId.isEmpty else { return areaId }
        return areaId + separator + basemapId
    }

    /// The portal's area id, with any basemap part removed.
    static func areaOf(_ key: String) -> String {
        key.components(separatedBy: separator).first ?? key
    }

    /// The basemap item id of an imagery package, or nil for streets.
    static func basemapOf(_ key: String) -> String? {
        guard let range = key.range(of: separator) else { return nil }
        let id = String(key[range.upperBound...])
        return id.isEmpty ? nil : id
    }
}

extension Array where Element == OfflineAreaWithPackage {
    /// The list the Offline areas screen shows: every area, then each of its imagery packages as a row of its
    /// own (named "Area · Basemap") so they download, update and delete like an area. The collection download
    /// uses the plain list and fetches streets only; imagery is chosen on that screen, one basemap at a time,
    /// because it is large.
    func withExtras(fallbackName: String) -> [OfflineAreaWithPackage] {
        flatMap { entry -> [OfflineAreaWithPackage] in
            let rows = (entry.extras ?? []).map { extra -> OfflineAreaWithPackage in
                var area = entry.area
                area.id = OfflinePackageKeys.key(areaId: entry.area.id, basemapId: extra.basemapId)
                area.name = "\(entry.area.name) · \(extra.basemapName ?? fallbackName)"
                let building = extra.status == "queued" || extra.status == "building"
                return OfflineAreaWithPackage(area: area,
                                              current: extra.status == "ready" ? extra : nil,
                                              pending: building ? extra : nil,
                                              lastFailure: extra.status == "failed" ? extra : nil)
            }
            return [entry] + rows
        }
    }
}

/// Pure apply helpers for delta pages. Mirrors `applyDeltaChanges` in the web client and Android's
/// LayerDeltaApply: last write per entity wins within a page; `delete` removes the row; every other
/// kind upserts a Feature keyed by `entity` (= `_global_id`), carrying the same extra properties a
/// full read inlines (`_observation_id`, `_edited_*`, `_created_*`), so a refreshed row keeps its conflict token.
enum LayerDeltaApply {
    /// Server max page size. A truncated page names its last row, so a write batch larger than a page still arrives whole.
    static let pageLimit = 10_000

    struct Result: Equatable {
        var upserts: [FeatureRecord]
        var deletes: [String]
    }

    static func apply(_ changes: [LayerDeltaChange], collectionId: String, dataLayerId: String, layerKey: String, cachedAt: String) -> Result {
        enum Entry { case upsert(FeatureRecord), delete }
        var order: [String] = []
        var byEntity: [String: Entry] = [:]
        func put(_ entity: String, _ entry: Entry) {
            if byEntity[entity] == nil { order.append(entity) }
            byEntity[entity] = entry
        }
        for change in changes {
            if change.kind == "delete" { put(change.entity, .delete); continue }
            var props: [String: JSONValue] = change.properties?.objectValue ?? [:]
            props["_global_id"] = .string(change.entity)
            props["_observation_id"] = .string(change.observationId)
            if let a = change.authorSub { props["_edited_by"] = .string(a) }
            if let t = change.txTime { props["_edited_at"] = .string(t) }
            if let by = change.createdBy {
                props["_created_by"] = .string(by)
                if let at = change.createdAt { props["_created_at"] = .string(at) }
            } else if change.kind == "create" {
                if let a = change.authorSub { props["_created_by"] = .string(a) }
                if let t = change.txTime { props["_created_at"] = .string(t) }
            }
            let feature = JSONValue.object([
                "type": .string("Feature"),
                "id": .string(change.entity),
                "geometry": change.geometry ?? .null,
                "properties": .object(props),
            ])
            put(change.entity, .upsert(FeatureRecord(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey,
                                                      globalId: change.entity, featureJson: feature.jsonString, cachedAt: cachedAt)))
        }
        var result = Result(upserts: [], deletes: [])
        for entity in order {
            switch byEntity[entity]! {
            case .upsert(let row): result.upserts.append(row)
            case .delete: result.deletes.append(entity)
            }
        }
        return result
    }
}

/// A server that cannot page past one version answered with no `nextAfter`; paging cannot progress, so pull in full.
struct DeltaStalled: Error, LocalizedError {
    var errorDescription: String? { "Delta cannot page past one version on this server" }
}

extension DownloadRules {
    /// Whether a failed delta refresh should fall back to a full pull. Only when the cursor itself is
    /// the problem: a server that cannot page past one version, or a 4xx (Gone, Not Found, bad cursor).
    /// A timeout, a dropped connection, a 5xx, auth or rate limiting stays a shortfall: pulling the whole
    /// layer over the same bad link would only fail slower.
    static func shouldFallbackToFull(_ error: Error) -> Bool {
        if error is DeltaStalled { return true }
        // The portal's own answer that the layer is no longer readable or gone: a whole read would only meet it again.
        if DownloadRules.noLongerReadable(error) { return false }
        guard let e = error as? PortalError else { return false }
        switch e {
        case .auth, .rateLimit: return false
        default: return (400...499).contains(e.status)
        }
    }

    /// Whether the features cached for `have` (nil: the whole layer) hold everything inside `want`
    /// (nil: the whole layer). A delta only reports changes, so when they do not, the layer needs a full pull.
    static func covers(have: Box?, want: Box?) -> Bool {
        guard let have else { return true }
        guard let want else { return false }
        return have[0] <= want[0] && have[1] <= want[1] && have[2] >= want[2] && have[3] >= want[3]
    }

    /// Whether the stored package for an area is already `packageId` with its file in place.
    static func isPackageCurrent(_ stored: OfflinePackageRecord?, packageId: String, supportDir: URL) -> Bool {
        guard let stored else { return false }
        return stored.packageId == packageId && FileManager.default.fileExists(atPath: stored.fileURL(in: supportDir).path)
    }
}
