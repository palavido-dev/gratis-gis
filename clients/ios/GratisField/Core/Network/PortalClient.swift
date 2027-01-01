// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Where the client gets a bearer token. `AuthSession` is the real one; tests use a fake.
protocol TokenProviding {
    func accessToken() async -> String?
    func refreshAccessToken() async -> String?
    /// Told about the portal's answers (status, and the body's `code` if any), so the session can notice the portal
    /// saying the account was removed. `token` is the access token the request carried, so an answer to an old request is not
    /// taken for the current session. Cheap, never throws. The default ignores it.
    func noteResponse(status: Int, code: String?, token: String?) async
}

extension TokenProviding {
    func noteResponse(status: Int, code: String?, token: String?) async {}
    func noteResponse(status: Int, code: String?) async { await noteResponse(status: status, code: code, token: nil) }
}

extension AuthSession: TokenProviding {}

/// One row of `GET /api/items`. `data` is present only with `full=1`.
struct ItemSummary: Codable, Equatable, Identifiable {
    let id: String
    let title: String
    let type: String
    var description: String?
    var updatedAt: String?
    var ownerId: String?
    var data: JSONValue?
    /// The item's tags, for the Collections search. Absent in some lists.
    var tags: [String]?

    /// False for a collection that is explicitly mapless; unknown data counts as mapped.
    var hasMap: Bool {
        guard let data else { return true }
        guard let id = data["mapId"]?.stringValue else { return false }
        return !id.isEmpty
    }
}

/// A sharing group the person is in, with the ids of the collections shared to it (`GET /api/items/collection-groups`).
struct CollectionGroup: Codable, Equatable, Identifiable {
    let id: String
    let title: String
    var itemIds: [String] = []
}

/// The portal's answer for a collection's map picture (see `PortalClient.collectionPreview`).
struct CollectionPreviewAnswer: Equatable {
    let notModified: Bool
    let bytes: Data?
    let etag: String?
    let attribution: String
}

/// What the collections list needs from the portal. A protocol so the list's
/// merge and offline rules can be tested without a network.
protocol CollectionsAPI {
    func listCollections(limit: Int) async throws -> [ItemSummary]
    /// The whole list, read page by page, and whether it is known to be whole.
    func listCollectionsPaged() async throws -> PagedItems
    func collectionGroups() async throws -> [CollectionGroup]
}

extension CollectionsAPI {
    func collectionGroups() async throws -> [CollectionGroup] { [] }
    /// A source that answers in one piece (a test's fake): whole unless it sent a full page of the old size.
    func listCollectionsPaged() async throws -> PagedItems {
        let items = try await listCollections(limit: 200)
        return PagedItems(items: items, complete: items.count < 200)
    }
}

/// A list read from the portal, and whether it is known to be the whole list (nothing past it, nothing skipped).
struct PagedItems: Equatable {
    var items: [ItemSummary]
    var complete: Bool
}

/// The portal-api client. One instance per signed-in portal.
///
/// Routes here are portal-api's own (`/api/...`), reached directly: the web
/// client goes through a BFF that this app does not have (docs/mobile-field-app.md,
/// "What the app talks to"). Every request carries the bearer token; a 401
/// refreshes it once and retries, as the Android client's Ktor Auth plugin does.
final class PortalClient: CollectionsAPI, DownloadAPI, FeatureWriteAPI, RuleListAPI {
    /// `PortalInfo.api.baseUrl`, ending in `/api`, no trailing slash.
    let apiBaseUrl: String
    private let tokens: TokenProviding
    private let session: URLSession

    /// API answers can hold records and photo addresses, so they are not kept in the shared on-disk cache that
    /// outlives a sign out. The tile session does the same.
    static let noCacheSession: URLSession = {
        let configuration = URLSessionConfiguration.default
        configuration.urlCache = nil
        return URLSession(configuration: configuration)
    }()

    init(apiBaseUrl: String, tokens: TokenProviding, session: URLSession = PortalClient.noCacheSession) {
        self.apiBaseUrl = apiBaseUrl.trimmingTrailingSlashes()
        self.tokens = tokens
        self.session = session
    }

    /// `GET /api/items?type=data_collection&full=1`. A collection with neither a `mapId` nor `targets` has nothing
    /// to open and is left out; a form-first collection (no map, a list of targets) is kept.
    func listCollections(limit: Int = PortalClient.listPage) async throws -> [ItemSummary] {
        try await listCollectionsPaged(pageSize: limit).items
    }

    /// Rows asked for in one request of a list read to the end.
    static let listPage = 100
    /// A stop for a list that never ends (10,000 rows).
    private static let maxListPages = 100
    /// How many times a list that moved while it was read is read again.
    private static let readTries = 3

    /// `listCollections`, with whether the list is known to be whole. The full row is asked for because the cards need
    /// its data (the map, the form targets, how it opens, its network); the list is read a page at a time.
    func listCollectionsPaged() async throws -> PagedItems { try await listCollectionsPaged(pageSize: Self.listPage) }

    func listCollectionsPaged(pageSize: Int) async throws -> PagedItems {
        let all = try await readAllPages(type: "data_collection", full: true, pageSize: pageSize)
        return PagedItems(items: all.items.filter(\.isUsable), complete: all.complete)
    }

    /// Reads `GET /api/items?type=...` page by page (`limit` and `offset`; the portal sorts by when each changed, then by
    /// id, so a page edge never splits a tie). A row met twice counts once. `complete` is true only when the end was
    /// reached, every page reported the same `X-Total-Count` as the first, and the rows read are exactly that many. A count
    /// that changes between pages means the list moved while it was read (a row removed shifts the later rows up, and one
    /// would be skipped), so the read starts again, up to `readTries` times, and otherwise reports incomplete. A failed
    /// page throws, so a list with a hole is never handed on as whole.
    private func readAllPages(type: String, full: Bool, pageSize: Int) async throws -> PagedItems {
        var last = PagedItems(items: [], complete: false)
        for _ in 0..<Self.readTries {
            last = try await readPagesOnce(type: type, full: full, pageSize: pageSize)
            if last.complete { return last }
        }
        return last
    }

    private func readPagesOnce(type: String, full: Bool, pageSize: Int) async throws -> PagedItems {
        var order: [String] = []
        var seen: [String: ItemSummary] = [:]
        var total: Int?
        func list() -> [ItemSummary] { order.compactMap { seen[$0] } }
        for page in 0..<Self.maxListPages {
            var query = [URLQueryItem(name: "type", value: type)]
            if full { query.append(URLQueryItem(name: "full", value: "1")) }
            query.append(URLQueryItem(name: "limit", value: String(pageSize)))
            query.append(URLQueryItem(name: "offset", value: String(page * pageSize)))
            let (data, response) = try await send(path: "items", query: query)
            let rows: [ItemSummary]
            do { rows = try JSONDecoder().decode([ItemSummary].self, from: data) }
            catch { throw PortalError.server(status: 200, message: String(format: String(localized: "msg_unexpected_answer"), "items")) }
            let count = response.value(forHTTPHeaderField: "X-Total-Count").flatMap { Int($0) }
            // The count is taken from the first page; every later page must say the same, or the list moved while it was read.
            if page == 0 { total = count } else if count != total { return PagedItems(items: list(), complete: false) }
            let before = seen.count
            for row in rows {
                if seen[row.id] == nil { order.append(row.id) }
                seen[row.id] = row
            }
            // A portal that ignores `offset` sends the same rows again: stop rather than loop, and say the list is not known whole.
            if !rows.isEmpty, seen.count == before { return PagedItems(items: list(), complete: false) }
            if rows.count < pageSize {
                // Exactly the count the portal gave; without one (an older portal), the short page is the end.
                return PagedItems(items: list(), complete: total.map { seen.count == $0 } ?? true)
            }
        }
        return PagedItems(items: list(), complete: false)
    }

    /// Whether the portal says this item is gone for the signed-in person: 404 (deleted) or 403 (no longer shared). Any
    /// other answer (401, a timeout, a server error) says nothing, so it is never "gone". Used before a saved copy is deleted.
    func itemIsGone(id: String) async -> Bool {
        do {
            _ = try await getItem(id: id)
            return false
        } catch PortalError.notFound {
            return true
        } catch PortalError.auth(let status, _, _) {
            return status == 403
        } catch {
            return false
        }
    }

    /// `GET /api/items/{id}/preview.jpg`: a small picture of a collection's map. `etag` is the one stored with the
    /// picture on the phone; the portal answers 304 (`notModified`) when nothing changed. `bytes` is nil when the portal
    /// has none to draw (an older portal, a form-only collection, a basemap it cannot render).
    func collectionPreview(id: String, etag: String?) async throws -> CollectionPreviewAnswer {
        do {
            // Never from URLCache: a cached answer could hand back an old picture that would then be stamped as current.
            let (data, response) = try await send(path: "items/\(Self.pathSegment(id))/preview.jpg", query: [],
                                                  headers: etag.map { ["If-None-Match": $0] } ?? [:], ignoreCache: true)
            if response.statusCode == 304 { return CollectionPreviewAnswer(notModified: true, bytes: nil, etag: etag, attribution: "") }
            return CollectionPreviewAnswer(
                notModified: false, bytes: data.isEmpty || data.count > 512 * 1024 ? nil : data,
                etag: response.value(forHTTPHeaderField: "ETag"),
                attribution: response.value(forHTTPHeaderField: "X-Preview-Attribution")?.removingPercentEncoding ?? "")
        } catch PortalError.notFound {
            return CollectionPreviewAnswer(notModified: false, bytes: nil, etag: nil, attribution: "")
        }
    }

    /// `GET /api/items/collection-groups`: the sharing groups the person is in that hold collections, with what is in each.
    func collectionGroups() async throws -> [CollectionGroup] {
        struct Answer: Decodable { let groups: [CollectionGroup] }
        let answer: Answer = try await get("items/collection-groups")
        return answer.groups
    }

    /// `GET /api/items?type=basemap&full=1`: the org's basemap library, for the map's picker.
    func listBasemaps(limit: Int = 200) async throws -> [ItemSummary] {
        try await get("items", query: [
            URLQueryItem(name: "type", value: "basemap"),
            URLQueryItem(name: "full", value: "1"),
            URLQueryItem(name: "limit", value: String(limit)),
        ])
    }

    /// `GET /api/items?type=network`: the utility networks the signed-in person can open. A portal that predates
    /// networks does not know the type and answers with every item, so the answer is filtered here too.
    /// The list is read to the end. `whole` is false when it may still be missing rows, so nothing is concluded from absence.
    func listNetworks(pageSize: Int = PortalClient.listPage) async throws -> (items: [ItemSummary], whole: Bool) {
        let all = try await readAllPages(type: "network", full: false, pageSize: pageSize)
        return (all.items.filter { $0.type == "network" }, all.complete)
    }

    /// `GET /api/networks/{id}/package?max=N`: a network as lines of JSON, handed to `onLine` as they arrive from the
    /// saved download. `etag` is the version of the copy on the phone; the portal answers 304 when it is still current.
    /// `.done` only when the last line is the end line, so a stream cut short is never taken for a whole network.
    /// The body is downloaded to a file and read from there in chunks, split on the newline byte only: Swift's own line
    /// splitting also breaks on U+2028, U+2029 and NEL, which a pasted label can hold.
    func streamNetworkPackage(id: String, max: Int, etag: String?, onLine: (String) async throws -> Void) async throws -> NetworkPackageResult {
        var token = await tokens.accessToken()
        func connect(_ token: String?) async throws -> (URL, HTTPURLResponse) {
            var headers = ["Accept": "application/x-ndjson"]
            if let etag { headers["If-None-Match"] = etag }
            let r = try request(path: "networks/\(Self.pathSegment(id))/package",
                                query: [URLQueryItem(name: "max", value: String(max))], headers: headers, token: token)
            let (file, response) = try await session.download(for: r, delegate: RedirectTokenGuard(apiBase: apiBaseUrl))
            guard let http = response as? HTTPURLResponse else { throw PortalError.server(status: 0, message: "No HTTP response") }
            // The system may remove its file once this call returns, so it moves to one of ours first.
            let mine = FileManager.default.temporaryDirectory.appendingPathComponent("package-\(UUID().uuidString).ndjson")
            try? FileManager.default.removeItem(at: mine)
            try FileManager.default.moveItem(at: file, to: mine)
            return (mine, http)
        }
        var (file, http) = try await connect(token)
        if http.statusCode == 401, let fresh = await tokens.refreshAccessToken(), fresh != token {
            try? FileManager.default.removeItem(at: file)
            token = fresh
            (file, http) = try await connect(token)
        }
        defer { try? FileManager.default.removeItem(at: file) }
        if http.statusCode == 304 { return .notModified }
        guard http.statusCode < 400 else {
            let data = (try? FileHandle(forReadingFrom: file).read(upToCount: 64 * 1024)) ?? Data()
            throw await failed(data, http, token: token)
        }
        var last = ""
        var tooLargeLimit: Int?
        do {
            try await NDJSONFile.forEachLine(in: file) { line in
                if line.hasPrefix("{\"tooLarge\"") {
                    if case .number(let n)? = JSONValue.parse(line)?["tooLarge"]?["limit"] { tooLargeLimit = Int(n) }
                }
                last = line
                try await onLine(line)
            }
        } catch NDJSONFile.LineError.tooLong {
            return .incomplete
        }
        if let limit = tooLargeLimit { return .tooLarge(limit: limit) }
        return last.hasPrefix("{\"end\"") ? .done(etag: http.value(forHTTPHeaderField: "ETag")) : .incomplete
    }

    /// `GET /api/items/{id}`.
    func getItem(id: String) async throws -> ItemSummary {
        try await get("items/\(Self.pathSegment(id))")
    }

    /// `GET /api/items/{id}/rule-lists`: for each layer of a data layer item that has rules, the pick list the portal
    /// resolves each rule's source name to (the layer owner's reading), or nil when it found none. `layerKey` asks for one layer.
    func ruleLists(dataLayerId: String, layerKey: String?) async throws -> RuleListsAnswer {
        let doc: JSONValue = try await get("items/\(Self.pathSegment(dataLayerId))/rule-lists",
                                           query: layerKey.map { [URLQueryItem(name: "layer", value: $0)] } ?? [])
        var out: [String: [String: String?]] = [:]
        for (key, names) in doc["lists"]?.objectValue ?? [:] {
            var inner: [String: String?] = [:]
            for (name, id) in names.objectValue ?? [:] { inner.updateValue(id.stringValue, forKey: name) }
            out[key] = inner
        }
        return RuleListsAnswer(lists: out, timeZone: doc["timeZone"]?.stringValue)
    }

    /// `GET /api/items/{id}/field-access`: what this account may do on each layer of a collection. Nil when the portal does not
    /// answer (an older portal, a poor link), so the app falls back to what the collection and layer settings say.
    func fieldAccess(collectionId: String) async -> CollectionFieldAccess? {
        try? await get("items/\(Self.pathSegment(collectionId))/field-access")
    }

    /// `GET /api/items/{id}/layers/{key}/tilejson.json`: the layer's `[west, south, east, north]`, for a layer whose item
    /// records no extent of its own (Android `getLayerBounds`). Nil when the portal leaves bounds out or the layer is empty.
    func layerBounds(dataLayerId: String, layerKey: String) async throws -> [Double]? {
        let doc: JSONValue = try await get("items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/tilejson.json")
        let box = (doc["bounds"]?.arrayValue ?? []).compactMap(\.doubleValue)
        return box.count == 4 ? box : nil
    }

    /// `GET /api/items/{id}/layers/{key}/geojson`, one keyset page. Raw bytes: a page can be large and the
    /// caller parses it. `dataCollectionId` names the collection the read is for (the server checks access through it).
    func getLayerGeoJson(dataLayerId: String, layerKey: String, bbox: Box?, limit: Int?,
                         cursor: String?, at: String?, dataCollectionId: String?) async throws -> Data {
        var query: [URLQueryItem] = []
        if let bbox { query.append(URLQueryItem(name: "bbox", value: bbox.map { String($0) }.joined(separator: ","))) }
        if let limit { query.append(URLQueryItem(name: "limit", value: String(limit))) }
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        if let at { query.append(URLQueryItem(name: "at", value: at)) }
        let headers = dataCollectionId.map { ["x-data-collection-id": $0] } ?? [:]
        return try await getData("items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/geojson",
                                 query: query, headers: headers)
    }

    /// `GET .../delta?since=N`: changes after that cursor, optionally inside a box, one page.
    func layerDelta(dataLayerId: String, layerKey: String, since: Int64, limit: Int?, after: String?, bbox: Box?) async throws -> LayerDeltaResponse {
        var query = [URLQueryItem(name: "since", value: String(since))]
        if let bbox { query.append(URLQueryItem(name: "bbox", value: bbox.map { String($0) }.joined(separator: ","))) }
        if let after { query.append(URLQueryItem(name: "after", value: after)) }
        if let limit { query.append(URLQueryItem(name: "limit", value: String(limit))) }
        return try await get("items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/delta", query: query)
    }

    /// `GET /api/items/{id}/offline-areas`.
    func listOfflineAreas(collectionId: String) async throws -> OfflineAreasResponse {
        try await get("items/\(Self.pathSegment(collectionId))/offline-areas")
    }

    /// `GET /api/items/{id}/offline-packages/{packageId}/file`, streamed by the system to a file and then moved
    /// to `destination`. The caller passes a temp name and renames after, so a partial download never looks complete.
    func downloadOfflinePackage(collectionId: String, packageId: String, to destination: URL,
                                onProgress: @escaping (_ received: Int64, _ total: Int64?) -> Void) async throws {
        let path = "items/\(Self.pathSegment(collectionId))/offline-packages/\(Self.pathSegment(packageId))/file"
        var token = await tokens.accessToken()
        var result = try await downloadOnce(path: path, token: token, onProgress: onProgress)
        if result.response.statusCode == 401, let fresh = await tokens.refreshAccessToken(), fresh != token {
            token = fresh
            try? FileManager.default.removeItem(at: result.file)
            result = try await downloadOnce(path: path, token: token, onProgress: onProgress)
        }
        guard result.response.statusCode < 400 else {
            let body = (try? Data(contentsOf: result.file)) ?? Data()
            try? FileManager.default.removeItem(at: result.file)
            throw await failed(body, result.response, token: token)
        }
        try? FileManager.default.removeItem(at: destination)
        try FileManager.default.moveItem(at: result.file, to: destination)
    }

    private func downloadOnce(path: String, token: String?, onProgress: @escaping (Int64, Int64?) -> Void) async throws -> (file: URL, response: HTTPURLResponse) {
        var req = try request(path: path, query: [], headers: [:], token: token)
        // The whole-request limit would cut off a large package part way; the stall timeout still ends one that stops moving.
        req.timeoutInterval = 60
        let delegate = ProgressDelegate(onProgress, apiBase: apiBaseUrl)
        let (file, response) = try await session.download(for: req, delegate: delegate)
        guard let http = response as? HTTPURLResponse else { throw PortalError.server(status: 0, message: "No HTTP response") }
        // The system deletes its temp file when this call returns, so keep our own.
        let kept = FileManager.default.temporaryDirectory.appendingPathComponent("gg-" + UUID().uuidString + ".part")
        try FileManager.default.moveItem(at: file, to: kept)
        return (kept, http)
    }

    /// The layer's head cursor, read with a cheap `delta?since=0&limit=1`.
    func layerHeadVersion(dataLayerId: String, layerKey: String) async throws -> LayerHead {
        struct Head: Decodable { let syncVersion: Int64; let clipFingerprint: String? }
        let head: Head = try await get("items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/delta",
                                       query: [URLQueryItem(name: "since", value: "0"), URLQueryItem(name: "limit", value: "1")])
        return LayerHead(syncVersion: head.syncVersion, clipFingerprint: head.clipFingerprint)
    }

    /// The layer's head cursor and what this person may read of it (`access=fingerprint`).
    func layerHeadWithAccess(dataLayerId: String, layerKey: String) async throws -> LayerHead {
        struct Head: Decodable { let syncVersion: Int64; let clipFingerprint: String?; let accessFingerprint: String? }
        let head: Head = try await get("items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/delta",
                                       query: [URLQueryItem(name: "since", value: "0"), URLQueryItem(name: "limit", value: "1"),
                                               URLQueryItem(name: "access", value: "fingerprint")])
        return LayerHead(syncVersion: head.syncVersion, clipFingerprint: head.clipFingerprint, accessFingerprint: head.accessFingerprint)
    }

    /// A change page that also carries the access fingerprint.
    func layerDeltaWithAccess(dataLayerId: String, layerKey: String, since: Int64, limit: Int?, after: String?, bbox: Box?) async throws -> LayerDeltaResponse {
        var query = [URLQueryItem(name: "since", value: String(since)), URLQueryItem(name: "access", value: "fingerprint")]
        if let bbox { query.append(URLQueryItem(name: "bbox", value: bbox.map { String($0) }.joined(separator: ","))) }
        if let after { query.append(URLQueryItem(name: "after", value: after)) }
        if let limit { query.append(URLQueryItem(name: "limit", value: String(limit))) }
        return try await get("items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/delta", query: query)
    }

    /// `POST /api/items/{id}/offline-requests`: choose an area on this phone. The portal snaps the box, queues the
    /// streets map and the imagery ticked, and answers with the area as it stands (a box already built is ready at once).
    func requestOfflineArea(collectionId: String, name: String, bbox: [Double], maxZoom: Int, basemapIds: [String],
                            refresh: Bool) async throws -> OfflineAreaWithPackage {
        let body: JSONObject = [
            "name": .string(name), "bbox": .array(bbox.map { .number($0) }), "maxZoom": .number(Double(maxZoom)),
            "imageryMaxZoom": .number(Double(OfflineImageryDetail.forStreets(maxZoom))),
            "basemapIds": .array(basemapIds.map { .string($0) }), "refresh": .bool(refresh),
        ]
        let (data, _) = try await send(path: "items/\(Self.pathSegment(collectionId))/offline-requests", query: [],
                                       method: "POST", body: Data(JSONValue.object(body).jsonString.utf8))
        struct Answer: Decodable { var area: OfflineAreaWithPackage }
        do { return try JSONDecoder().decode(Answer.self, from: data).area }
        catch { throw PortalError.server(status: 200, message: String(format: String(localized: "msg_unexpected_answer"), "offline-requests")) }
    }

    /// `PATCH /api/items/{id}/offline-requests/{areaId}`: rename one of this person's own areas.
    func renameOfflineArea(collectionId: String, areaId: String, name: String) async throws {
        let body: JSONObject = ["name": .string(name)]
        _ = try await send(path: "items/\(Self.pathSegment(collectionId))/offline-requests/\(Self.pathSegment(areaId))", query: [],
                           method: "PATCH", body: Data(JSONValue.object(body).jsonString.utf8))
    }

    /// `POST /api/items/{id}/offline-estimate`: what each map would cost for a box.
    func estimateOffline(collectionId: String, bbox: [Double], maxZoom: Int) async throws -> OfflineEstimateResponse {
        let body: JSONObject = ["bbox": .array(bbox.map { .number($0) }), "minZoom": .number(0), "maxZoom": .number(Double(maxZoom)),
                                "imageryMaxZoom": .number(Double(OfflineImageryDetail.forStreets(maxZoom)))]
        let (data, _) = try await send(path: "items/\(Self.pathSegment(collectionId))/offline-estimate", query: [],
                                       method: "POST", body: Data(JSONValue.object(body).jsonString.utf8))
        do { return try JSONDecoder().decode(OfflineEstimateResponse.self, from: data) }
        catch { throw PortalError.server(status: 200, message: String(format: String(localized: "msg_unexpected_answer"), "offline-estimate")) }
    }

    /// `POST /api/items/{id}/layers/{key}/features`: one new feature, keyed by its global id so a resend is
    /// absorbed by the server. Throws `PortalError` when the portal refuses, `URLError` when there is no answer.
    func insertFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String,
                       geometry: JSONValue?, properties: JSONValue) async throws {
        let feature: JSONValue = .object(["globalId": .string(globalId), "geometry": geometry ?? .null, "properties": properties])
        let body = JSONValue.object(["features": .array([feature])]).jsonString
        _ = try await send(path: "items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/features", query: [],
                           headers: ["x-data-collection-id": collectionId], method: "POST", body: Data(body.utf8))
    }

    /// `PATCH .../features/{globalId}`: the changed properties and, when the shape moved, the new geometry. With
    /// `checkOnly` the server only says whether it would accept the change (a conflict or schema refusal comes back
    /// without anything written). The answer is the written feature, when the server sends one.
    func patchFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String, properties: JSONValue,
                      geometry: JSONValue?, baseObservationId: String?, checkOnly: Bool) async throws -> Data? {
        var body: JSONObject = ["properties": properties]
        if let geometry, geometry != .null { body["geometry"] = geometry }
        if let baseObservationId { body["baseObservationId"] = .string(baseObservationId) }
        if checkOnly { body["checkOnly"] = .bool(true) }
        let path = "items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/features/\(Self.pathSegment(globalId))"
        return try await send(path: path, query: [], headers: ["x-data-collection-id": collectionId], method: "PATCH",
                              body: Data(JSONValue.object(body).jsonString.utf8)).0
    }

    /// `GET .../features/{globalId}/related`: per related table of the feature, its count under the caller's own scope, the
    /// newest few records and whether the caller may add one. For a collection that is not downloaded; a downloaded one
    /// lists its related records from the phone.
    func getRelated(dataLayerId: String, layerKey: String, globalId: String, latest: Int, collectionId: String) async throws -> JSONValue {
        let path = "items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/features/\(Self.pathSegment(globalId))/related"
        let data = try await send(path: path, query: [URLQueryItem(name: "latest", value: String(latest))],
                                  headers: ["x-data-collection-id": collectionId]).0
        return JSONValue.parse(String(decoding: data, as: UTF8.self)) ?? .object([:])
    }

    /// `POST /api/field/queue-manifest`: the phone's queue as metadata only, so an admin can see what is waiting. The
    /// server answers 204. Throws on refusal; the caller treats that as best effort.
    func postQueueManifest(_ body: JSONValue) async throws {
        _ = try await send(path: "field/queue-manifest", query: [], method: "POST", body: Data(body.jsonString.utf8))
    }

    /// `PATCH .../features/{globalId}/photos`: add photos to a record this person created. Works where editing is off or an
    /// own-edit window is set; the portal appends the descriptors whose `key` is not there yet and changes nothing else.
    func addFormPhotos(dataLayerId: String, layerKey: String, collectionId: String, globalId: String, answers: JSONValue) async throws -> Data? {
        let path = "items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/features/\(Self.pathSegment(globalId))/photos"
        return try await send(path: path, query: [], headers: ["x-data-collection-id": collectionId], method: "PATCH",
                              body: Data(JSONValue.object(["answers": answers]).jsonString.utf8)).0
    }

    /// `DELETE .../features/{globalId}`, with the same optional guard and dry run.
    func deleteFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String,
                       baseObservationId: String?, checkOnly: Bool, deleteRelated: Bool = false) async throws {
        var body: JSONObject = [:]
        if let baseObservationId { body["baseObservationId"] = .string(baseObservationId) }
        if checkOnly { body["checkOnly"] = .bool(true) }
        if deleteRelated { body["deleteRelated"] = .bool(true) }
        let path = "items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/features/\(Self.pathSegment(globalId))"
        _ = try await send(path: path, query: [], headers: ["x-data-collection-id": collectionId], method: "DELETE",
                           body: body.isEmpty ? nil : Data(JSONValue.object(body).jsonString.utf8))
    }

    /// `GET ...features?entity=`: the feature with this global id as the server has it (a GeoJSON collection).
    func featuresByEntity(dataLayerId: String, layerKey: String, collectionId: String, globalId: String) async throws -> Data {
        try await send(path: "items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/features",
                       query: [URLQueryItem(name: "entity", value: globalId)], headers: ["x-data-collection-id": collectionId]).0
    }

    /// `POST .../features/{globalId}/attachments`: register an object already in storage. The feature must exist.
    func registerAttachment(dataLayerId: String, layerKey: String, globalId: String, fileName: String, mime: String,
                            sizeBytes: Int64, storageKey: String, storageUrl: String) async throws {
        let body = JSONValue.object(["fileName": .string(fileName), "mime": .string(mime), "sizeBytes": .number(Double(sizeBytes)),
                                     "storageKey": .string(storageKey), "storageUrl": .string(storageUrl)])
        _ = try await send(path: "items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/features/\(Self.pathSegment(globalId))/attachments",
                           query: [], method: "POST", body: Data(body.jsonString.utf8))
    }

    /// `DELETE .../features/{globalId}/attachments/{attachmentId}`: 204 when gone. `collectionId` goes in
    /// `x-data-collection-id`, which the own-edit window check needs.
    func deleteAttachment(dataLayerId: String, layerKey: String, globalId: String, attachmentId: String, collectionId: String) async throws {
        _ = try await send(path: "items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/features/\(Self.pathSegment(globalId))/attachments/\(Self.pathSegment(attachmentId))",
                           query: [], headers: ["x-data-collection-id": collectionId], method: "DELETE")
    }

    /// `GET .../features-search?exact=1`: the features of one sublayer whose `fields` (its barcode questions) hold exactly
    /// `code`, ignoring case, spaces at the ends and the UPC-A or EAN-13 form. For scan to find on a collection that is not
    /// downloaded; the portal applies the caller's own scope. The body has `results` with `id`, `properties` and `point`.
    func findByCode(dataLayerId: String, layerKey: String, code: String, fields: [String], collectionId: String?) async throws -> Data {
        try await send(path: "items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/features-search",
                       query: [URLQueryItem(name: "q", value: code), URLQueryItem(name: "fields", value: fields.joined(separator: ",")),
                               URLQueryItem(name: "exact", value: "1"), URLQueryItem(name: "limit", value: "50")],
                       headers: collectionId.map { ["x-data-collection-id": $0] } ?? [:]).0
    }

    /// `GET .../features-search` (for a `query`) or `.../features-page` (with none) of one sublayer: at most `limit` features the
    /// caller's own scope lets them read. A search answers `results` (with `id`, `properties`, `point`); a page answers
    /// `features` (with `id`, `properties`; no places).
    func searchLayerFeatures(dataLayerId: String, layerKey: String, query: String, limit: Int, bbox: String? = nil) async throws -> Data {
        let base = "items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))"
        let trimmed = query.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            // Only the features around the person, so a first list can be nearest first.
            // A page carries no places unless asked: one point each is enough to say which is nearest.
            var items = [URLQueryItem(name: "limit", value: String(limit)), URLQueryItem(name: "geometry", value: "centroid")]
            if let bbox { items.append(URLQueryItem(name: "bbox", value: bbox)) }
            return try await send(path: base + "/features-page", query: items).0
        }
        return try await send(path: base + "/features-search", query: [URLQueryItem(name: "q", value: trimmed), URLQueryItem(name: "limit", value: String(limit))]).0
    }

    /// `GET .../features/{globalId}/attachments`: the attachments the portal holds for the feature.
    func listAttachments(dataLayerId: String, layerKey: String, globalId: String) async throws -> [AttachmentSummary] {
        let data = try await send(path: "items/\(Self.pathSegment(dataLayerId))/layers/\(Self.pathSegment(layerKey))/features/\(Self.pathSegment(globalId))/attachments",
                                  query: []).0
        do { return try JSONDecoder().decode([AttachmentSummary].self, from: data) }
        catch { throw PortalError.server(status: 200, message: String(format: String(localized: "msg_unexpected_answer"), "attachments")) }
    }

    /// The bytes at `address`: an attachment's or a form photo's `storageUrl` / `url`, which are the portal's own
    /// addresses (a path on the portal's host, or the full address). The sign-in token goes with the request and never
    /// to another host. Refuses more than `maxBytes`, so a huge file cannot fill memory.
    func bytes(of address: String, maxBytes: Int = 30 * 1024 * 1024) async throws -> Data {
        guard let url = portalAddress(address) else { throw PortalError.validation(status: 400, message: "Not an address on this portal.") }
        var token = await tokens.accessToken()
        func get() async throws -> (Data, HTTPURLResponse) {
            var r = URLRequest(url: url, timeoutInterval: 60)
            if let token { r.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
            // A redirect to another host (a storage address) must not carry the sign-in token.
            return try await performCapped(r, maxBytes: maxBytes)
        }
        var (data, response) = try await get()
        if response.statusCode == 401, let fresh = await tokens.refreshAccessToken(), fresh != token {
            token = fresh
            (data, response) = try await get()
        }
        guard response.statusCode < 400 else { throw await failed(data, response, token: token) }
        await tokens.noteResponse(status: response.statusCode, code: nil)
        return data
    }

    /// Reads a body as it arrives and stops at `maxBytes`: a declared length over the cap is refused before any byte is
    /// read, and a body with none is cut off at the cap, so a huge file never sits whole in memory.
    private func performCapped(_ request: URLRequest, maxBytes: Int) async throws -> (Data, HTTPURLResponse) {
        let (stream, response) = try await session.bytes(for: request, delegate: RedirectTokenGuard(apiBase: apiBaseUrl))
        guard let http = response as? HTTPURLResponse else { throw PortalError.server(status: 0, message: "No HTTP response") }
        let tooBig = PortalError.validation(status: 413, message: "The file is larger than \(maxBytes) bytes.")
        if http.statusCode < 400, response.expectedContentLength > Int64(maxBytes) { throw tooBig }
        var data = Data()
        if response.expectedContentLength > 0 { data.reserveCapacity(Int(min(response.expectedContentLength, Int64(maxBytes)))) }
        for try await byte in stream {
            data.append(byte)
            // An error page is read up to the same cap; its text is only a sentence.
            if data.count > maxBytes { throw tooBig }
        }
        return (data, http)
    }

    /// Marks an address that is a path under the API itself, not a stored address.
    static let apiPrefix = "api:"

    /// An attachment's download route, as an address `bytes(of:)` understands. The bytes come through the portal (the
    /// same route the web uses), never from the storage host, whose address is not reachable with the sign-in token.
    static func attachmentDownloadAddress(dataLayerId: String, layerKey: String, globalId: String, attachmentId: String) -> String {
        apiPrefix + "items/\(pathSegment(dataLayerId))/layers/\(pathSegment(layerKey))/features/\(pathSegment(globalId))/attachments/\(pathSegment(attachmentId))/download"
    }

    /// `address` as a URL on the portal's own API, or nil for any other host.
    func portalAddress(_ address: String) -> URL? {
        guard let base = URL(string: apiBaseUrl) else { return nil }
        let candidate: URL?
        if address.hasPrefix(Self.apiPrefix) {
            // "api:" + a path under the API (an attachment's download route).
            candidate = URL(string: apiBaseUrl + "/" + address.dropFirst(Self.apiPrefix.count))
        } else if address.hasPrefix("/") && !address.hasPrefix("//") {
            guard let scheme = base.scheme, let host = base.host else { return nil }
            candidate = URL(string: "\(scheme)://\(host)\(base.port.map { ":\($0)" } ?? "")" + address)
        } else {
            candidate = URL(string: address)
        }
        guard let url = candidate, isApiUrl(url) else { return nil }
        // A photo the portal stored for a form answer is kept at the web app's own path, `/api/portal/<rest>`, which the
        // web server forwards to the API as `<apiBase>/<rest>` for a browser session only. The app asks the API directly.
        // Worked out on the encoded path, so a space or an accented character in a stored address stays encoded.
        guard var parts = URLComponents(url: url, resolvingAgainstBaseURL: false),
              let baseParts = URLComponents(url: base, resolvingAgainstBaseURL: false) else { return url }
        let basePath = baseParts.percentEncodedPath.trimmingTrailingSlashes()
        let webPrefix = basePath + "/portal/"
        if parts.percentEncodedPath.hasPrefix(webPrefix) {
            parts.percentEncodedPath = basePath + "/" + parts.percentEncodedPath.dropFirst(webPrefix.count)
            return parts.url
        }
        return url
    }

    func presignUpload(contentType: String, sizeBytes: Int64) async throws -> PresignedUpload {
        let body = JSONValue.object(["kind": .string("feature-attachment"), "contentType": .string(contentType),
                                     "sizeBytes": .number(Double(sizeBytes))]).jsonString
        let (data, _) = try await send(path: "storage/presign-upload", query: [], method: "POST", body: Data(body.utf8))
        do { return try JSONDecoder().decode(PresignedUpload.self, from: data) }
        catch { throw PortalError.server(status: 200, message: String(format: String(localized: "msg_unexpected_answer"), "storage/presign-upload")) }
    }

    /// Set by the outbox while a pass runs: called as upload bytes are sent.
    var uploadProgress: (@Sendable () -> Void)?

    /// The URL is signed, so no Authorization header goes with it: the token must never reach the storage host, and
    /// it would break the signature. A photo on a poor link can take longer than an API call, so the wait is long; the timeout is per stall (no data moving for two minutes), not for the whole upload.
    func putPresigned(uploadUrl: String, data: Data, contentType: String) async throws {
        guard let url = URL(string: uploadUrl), url.scheme == "https" || url.scheme == "http" else {
            throw PortalError.validation(status: 400, message: "Bad upload address")
        }
        var request = URLRequest(url: url, timeoutInterval: 120)
        request.httpMethod = "PUT"
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        let (body, response) = try await session.upload(for: request, from: data, delegate: RedirectTokenGuard(apiBase: apiBaseUrl, onBytes: uploadProgress))
        guard let http = response as? HTTPURLResponse else { throw PortalError.server(status: 0, message: "No HTTP response") }
        guard http.statusCode < 400 else { throw await failed(body, http) }
    }

    /// The same, sending a file from disk as a stream. The token never goes with it, as above.
    func putPresignedFile(uploadUrl: String, file: URL, contentType: String) async throws {
        guard let url = URL(string: uploadUrl), url.scheme == "https" || url.scheme == "http" else {
            throw PortalError.validation(status: 400, message: "Bad upload address")
        }
        var request = URLRequest(url: url, timeoutInterval: 120)
        request.httpMethod = "PUT"
        request.setValue(contentType, forHTTPHeaderField: "Content-Type")
        let (body, response) = try await session.upload(for: request, fromFile: file, delegate: RedirectTokenGuard(apiBase: apiBaseUrl, onBytes: uploadProgress))
        guard let http = response as? HTTPURLResponse else { throw PortalError.server(status: 0, message: "No HTTP response") }
        guard http.statusCode < 400 else { throw await failed(body, http) }
    }

    func get<T: Decodable>(_ path: String, query: [URLQueryItem] = []) async throws -> T {
        let (data, _) = try await send(path: path, query: query)
        do { return try JSONDecoder().decode(T.self, from: data) }
        catch { throw PortalError.server(status: 200, message: String(format: String(localized: "msg_unexpected_answer"), "\(path)")) }
    }

    /// Raw bytes of a GET, for GeoJSON and files the caller parses or streams itself.
    func getData(_ path: String, query: [URLQueryItem] = [], headers: [String: String] = [:]) async throws -> Data {
        try await send(path: path, query: query, headers: headers).0
    }

    private func request(path: String, query: [URLQueryItem], headers: [String: String], token: String?,
                         method: String = "GET", body: Data? = nil) throws -> URLRequest {
        guard var components = URLComponents(string: apiBaseUrl + "/" + path) else {
            throw PortalError.validation(status: 400, message: "Bad request path: \(path)")
        }
        if !query.isEmpty { components.queryItems = query }
        guard let url = components.url else { throw PortalError.validation(status: 400, message: "Bad request path: \(path)") }
        var request = URLRequest(url: url, timeoutInterval: 60)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        if let body {
            request.httpBody = body
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
        if let token { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return request
    }

    private func send(path: String, query: [URLQueryItem], headers: [String: String] = [:],
                      method: String = "GET", body: Data? = nil, ignoreCache: Bool = false) async throws -> (Data, HTTPURLResponse) {
        var token = await tokens.accessToken()
        var first = try request(path: path, query: query, headers: headers, token: token, method: method, body: body)
        if ignoreCache { first.cachePolicy = .reloadIgnoringLocalCacheData }
        var (data, response) = try await perform(first)
        if response.statusCode == 401, let fresh = await tokens.refreshAccessToken(), fresh != token {
            token = fresh
            var again = try request(path: path, query: query, headers: headers, token: token, method: method, body: body)
            if ignoreCache { again.cachePolicy = .reloadIgnoringLocalCacheData }
            (data, response) = try await perform(again)
        }
        guard response.statusCode < 400 else { throw await failed(data, response, token: token) }
        await tokens.noteResponse(status: response.statusCode, code: nil)
        return (data, response)
    }

    /// Every request goes through the redirect guard: a redirect off the portal's API never carries the sign-in token.
    private func perform(_ request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (data, response) = try await session.data(for: request, delegate: RedirectTokenGuard(apiBase: apiBaseUrl))
        guard let http = response as? HTTPURLResponse else {
            throw PortalError.server(status: 0, message: "No HTTP response")
        }
        return (data, http)
    }

    /// The error for a refused answer, after telling the session about it (see `TokenProviding.noteResponse`).
    private func failed(_ data: Data, _ response: HTTPURLResponse, token: String? = nil) async -> PortalError {
        let err = Self.error(from: data, response: response)
        var code: String?
        if case .auth(_, _, let c) = err { code = c }
        await tokens.noteResponse(status: response.statusCode, code: code, token: token)
        return err
    }

    static func error(from data: Data, response: HTTPURLResponse) -> PortalError {
        let body = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        return PortalError.forStatus(response.statusCode,
                                     message: PortalError.message(from: data, status: response.statusCode),
                                     retryAfter: response.value(forHTTPHeaderField: "Retry-After"), body: body)
    }

    /// A path segment, percent-encoded, so an id or layer key with a slash or space cannot change the route.
    static func pathSegment(_ s: String) -> String {
        var allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
        return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
    }

    static func hasDotSegment(_ url: URL) -> Bool {
        let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath ?? url.path
        return path.split(separator: "/", omittingEmptySubsequences: false).contains { seg in
            let t = seg.lowercased()
            return t == ".." || t == "." || t == "%2e%2e" || t == "%2e"
        }
    }

    /// The bearer token goes only to the portal's own host. A presigned upload to the
    /// storage host must not carry it: it invalidates the signature.
    func isApiUrl(_ url: URL) -> Bool { Self.isApiUrl(url, apiBase: apiBaseUrl) }

    /// `isApiUrl` for a portal address given as text, so the picture rules can use it without a client.
    static func isApiUrl(_ url: URL, apiBase apiBaseUrl: String) -> Bool {
        guard let base = URL(string: apiBaseUrl) else { return false }
        // Scheme and host are not case sensitive.
        guard url.scheme?.lowercased() == base.scheme?.lowercased(), url.host?.lowercased() == base.host?.lowercased(),
              url.port == base.port else { return false }
        // A dot segment can step out of the API path on the same host, so it is never the API.
        guard !hasDotSegment(url) else { return false }
        let basePath = base.path.trimmingTrailingSlashes()
        return url.path == basePath || url.path.hasPrefix(basePath + "/")
    }
}

/// Reports bytes as the system writes the download, for the progress bar.
private final class ProgressDelegate: NSObject, URLSessionDownloadDelegate {
    private let onProgress: (Int64, Int64?) -> Void
    private let guardian: RedirectTokenGuard
    init(_ onProgress: @escaping (Int64, Int64?) -> Void, apiBase: String) {
        self.onProgress = onProgress
        guardian = RedirectTokenGuard(apiBase: apiBase)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        guardian.urlSession(session, task: task, willPerformHTTPRedirection: response, newRequest: request, completionHandler: completionHandler)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        onProgress(totalBytesWritten, totalBytesExpectedToWrite > 0 ? totalBytesExpectedToWrite : nil)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {}
}

/// Takes the Authorization header off a redirect that leaves the portal's API (Apple does not promise to do it on a
/// host change), like the tile loader's guard.
final class RedirectTokenGuard: NSObject, URLSessionTaskDelegate {
    private let apiBase: String
    /// Called as upload bytes leave the phone, so a send watchdog can tell a slow upload from a stuck one.
    private let onBytes: (@Sendable () -> Void)?
    init(apiBase: String, onBytes: (@Sendable () -> Void)? = nil) {
        self.apiBase = apiBase
        self.onBytes = onBytes
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didSendBodyData bytesSent: Int64, totalBytesSent: Int64,
                    totalBytesExpectedToSend: Int64) {
        onBytes?()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(PortalTileAuth.redirected(request, apiBase: apiBase))
    }
}
