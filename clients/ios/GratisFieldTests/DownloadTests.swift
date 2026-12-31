// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

private func item(_ id: String, _ type: String, _ data: String?) -> ItemSummary {
    let body = #"{"id":"\#(id)","title":"T-\#(id)","type":"\#(type)""# + (data.map { #","data":\#($0)"# } ?? "") + "}"
    return try! JSONDecoder().decode(ItemSummary.self, from: Data(body.utf8))
}

private final class StubAPI: DownloadAPI {
    var items: [String: ItemSummary] = [:]
    var itemErrors: [String: Error] = [:]
    /// Pages per "dataLayerId:layerKey"; each call to getLayerGeoJson serves the next.
    var pages: [String: [String]] = [:]
    var pageErrors: [String: Error] = [:]
    /// The signal goes after the first page of a read.
    var failSecondPage = false
    var head: Int64? = 7
    /// What the portal says this account may do; nil answers as an older portal would.
    var access: CollectionFieldAccess?
    private(set) var geoJsonCalls: [(cursor: String?, at: String?, bbox: Box?, collection: String?)] = []
    private var served: [String: Int] = [:]

    func getItem(id: String) async throws -> ItemSummary {
        if let e = itemErrors[id] { throw e }
        guard let i = items[id] else { throw PortalError.notFound(message: "no \(id)") }
        return i
    }

    func fieldAccess(collectionId: String) async -> CollectionFieldAccess? { access }

    func getLayerGeoJson(dataLayerId: String, layerKey: String, bbox: Box?, limit: Int?,
                         cursor: String?, at: String?, dataCollectionId: String?) async throws -> Data {
        let key = "\(dataLayerId):\(layerKey)"
        geoJsonCalls.append((cursor, at, bbox, dataCollectionId))
        if let e = pageErrors[key] { throw e }
        if failSecondPage && cursor != nil { throw PortalError.server(status: 502, message: "cut off") }
        let n = served[key, default: 0]
        served[key] = n + 1
        let list = pages[key] ?? []
        return Data(list[min(n, list.count - 1)].utf8)
    }

    var headFingerprint: String?
    /// What the portal says the access fingerprint is now; nil answers as an older portal would.
    var accessFp: String?
    var accessFpAtHead: String?

    func layerHeadWithAccess(dataLayerId: String, layerKey: String) async throws -> LayerHead {
        guard let head else { throw PortalError.server(status: 500, message: "no head") }
        return LayerHead(syncVersion: head, clipFingerprint: headFingerprint, accessFingerprint: accessFpAtHead ?? accessFp)
    }

    func layerDeltaWithAccess(dataLayerId: String, layerKey: String, since: Int64, limit: Int?, after: String?, bbox: Box?) async throws -> LayerDeltaResponse {
        var r = try await layerDelta(dataLayerId: dataLayerId, layerKey: layerKey, since: since, limit: limit, after: after, bbox: bbox)
        r.accessFingerprint = accessFp
        return r
    }

    func layerHeadVersion(dataLayerId: String, layerKey: String) async throws -> LayerHead {
        guard let head else { throw PortalError.server(status: 500, message: "no head") }
        return LayerHead(syncVersion: head, clipFingerprint: headFingerprint)
    }

    // Delta
    var deltaPages: [LayerDeltaResponse] = []
    var deltaError: Error?
    private(set) var deltaCalls: [(since: Int64, after: String?, bbox: Box?)] = []
    private var deltaServed = 0

    func layerDelta(dataLayerId: String, layerKey: String, since: Int64, limit: Int?, after: String?, bbox: Box?) async throws -> LayerDeltaResponse {
        deltaCalls.append((since, after, bbox))
        if let e = deltaError { throw e }
        guard deltaServed < deltaPages.count else { return LayerDeltaResponse(syncVersion: since) }
        defer { deltaServed += 1 }
        return deltaPages[deltaServed]
    }

    // Packages
    var areas: [OfflineAreaWithPackage] = []
    var areasError: Error?
    var packageError: Error?
    private(set) var packageDownloads: [String] = []

    func listOfflineAreas(collectionId: String) async throws -> OfflineAreasResponse {
        if let e = areasError { throw e }
        return OfflineAreasResponse(areas: areas)
    }

    func downloadOfflinePackage(collectionId: String, packageId: String, to destination: URL,
                                onProgress: @escaping (Int64, Int64?) -> Void) async throws {
        if let e = packageError { throw e }
        packageDownloads.append(packageId)
        try Data("pmtiles-\(packageId)".utf8).write(to: destination)
        onProgress(10, 10)
    }

    func restartPaging() { served = [:]; geoJsonCalls = []; deltaServed = 0; deltaCalls = [] }
}

private func change(_ entity: String, _ kind: String, version: Int64, props: String = "{}") -> LayerDeltaChange {
    LayerDeltaChange(observationId: "o-\(entity)-\(version)", entity: entity, kind: kind, syncVersion: version,
                     txTime: "2026-12-05T00:00:00Z", authorSub: "u9", createdBy: nil, createdAt: nil,
                     geometry: kind == "delete" ? nil : JSONValue.parse(#"{"type":"Point","coordinates":[3,4]}"#),
                     properties: JSONValue.parse(props))
}

private func area(_ id: String, package: String?, status: String = "ready") -> OfflineAreaWithPackage {
    OfflineAreaWithPackage(
        area: OfflineArea(id: id, name: "Area \(id)", bbox: [0, 0, 1, 1], minZoom: 5, maxZoom: 14, refreshDays: nil),
        current: package.map { OfflinePackageSummary(id: $0, areaId: id, status: status, bbox: nil, minZoom: nil, maxZoom: nil,
                                                      tileCount: nil, sizeBytes: 1000, error: nil, createdAt: nil) })
}

private func feature(_ gid: String?, id: String? = nil) -> String {
    let props = gid.map { #"{"_global_id":"\#($0)","kind":"a"}"# } ?? #"{"kind":"a"}"#
    let idPart = id.map { #""id":"\#($0)","# } ?? ""
    return #"{"type":"Feature",\#(idPart)"geometry":{"type":"Point","coordinates":[1,2]},"properties":\#(props)}"#
}

final class DownloadTests: XCTestCase {
    private let scope = AccountScope(userId: "u1", portal: "https://p/api")

    private func makeAPI() -> StubAPI {
        let api = StubAPI()
        api.items["m1"] = item("m1", "map", #"{"layers":[{"source":{"kind":"data-layer","itemId":"dl1","layerKey":"pts"}}]}"#)
        api.items["dl1"] = item("dl1", "data_layer", #"""
            {"version":3,"layers":[{"id":"pts","label":"Points","geometryType":"Point","editingPolicy":"own-rows","featureCount":3,
              "fields":[{"name":"kind","domain":{"type":"coded-value-ref","pickListItemId":"pl1"}}]}]}
            """#)
        api.items["f1"] = item("f1", "form", #"{"requiredEngineVersion":3,"questions":[{"id":"q","children":[{"pickListId":"pl2"}]}]}"#)
        api.items["pl1"] = item("pl1", "pick_list", #"{"items":[]}"#)
        api.items["pl2"] = item("pl2", "pick_list", #"{"items":[]}"#)
        api.pages["dl1:pts"] = [
            #"{"type":"FeatureCollection","asOf":"T0","nextCursor":"c1","features":[\#(feature("g1")),\#(feature(nil, id: "fid2"))]}"#,
            #"{"type":"FeatureCollection","features":[\#(feature(nil))]}"#,
        ]
        return api
    }

    private var collection: ItemSummary {
        item("c1", "data_collection", #"{"mapId":"m1","formBindings":{"pts":{"formItemId":"f1"}}}"#)
    }

    private lazy var packageDir: URL = {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("gg-test-" + UUID().uuidString, isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }()

    private func downloader(_ api: StubAPI, _ db: FieldDatabase, portalSendsLayerCodes: Bool = false) -> OfflineDownloader {
        var tick = 0
        let engine = try! FieldEngine.load()
        return OfflineDownloader(api: api, db: db, supportDir: packageDir, schemaHash: { _ in "hash16" },
                                 deltaNext: { try await engine.callJSON("sync.deltaNext", $0) }, clock: {
            tick += 1
            return Date(timeIntervalSince1970: 1_800_000_000 + Double(tick) * 10)
        }, portalSendsLayerCodes: portalSendsLayerCodes)
    }

    func testFullDownloadWritesLayersFeaturesFormsAndPickLists() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let final = try await downloader(api, db).download(collection, scope: scope) { _ in }

        XCTAssertEqual(final.phase, .done)
        XCTAssertEqual(final.layers, 1)
        XCTAssertEqual(final.features, 3)
        XCTAssertEqual(final.forms, 1)
        XCTAssertTrue(final.shortfalls.isEmpty)

        let layers = try await db.layers(collectionId: "c1")
        XCTAssertEqual(layers.count, 1)
        XCTAssertEqual(layers[0].label, "Points")
        XCTAssertEqual(layers[0].schemaHash, "hash16")
        XCTAssertEqual(layers[0].syncVersion, 7, "the head cursor is read before the pull")
        XCTAssertNil(layers[0].syncBboxJson, "a small layer is cached whole")
        XCTAssertEqual(layers[0].boundFormItemId, "f1")
        XCTAssertEqual(layers[0].editingPolicy, "own-rows")
        XCTAssertTrue(layers[0].addable)

        let features = try await db.features(collectionId: "c1", dataLayerId: "dl1", layerKey: "pts")
        XCTAssertEqual(features.count, 3)
        XCTAssertTrue(features.map(\.globalId).contains("g1"))
        XCTAssertTrue(features.map(\.globalId).contains("fid2"))
        XCTAssertTrue(features.contains { $0.globalId.hasPrefix("synth:") })

        // The second page asks with the first page's cursor and asOf, and names the collection.
        XCTAssertEqual(api.geoJsonCalls.count, 2)
        XCTAssertNil(api.geoJsonCalls[0].cursor)
        XCTAssertEqual(api.geoJsonCalls[1].cursor, "c1")
        XCTAssertEqual(api.geoJsonCalls[1].at, "T0")
        XCTAssertEqual(api.geoJsonCalls[1].collection, "c1")

        let form = try await db.form(id: "f1")
        XCTAssertEqual(form?.requiredEngineVersion, 3)
        let pl1 = try await db.form(id: PickListRefs.key(scope, "pl1"))
        let pl2 = try await db.form(id: PickListRefs.key(scope, "pl2"))
        XCTAssertNotNil(pl1, "named by a layer field")
        XCTAssertNotNil(pl2, "named by a form question inside a group")

        let row = try await db.collection(id: "c1")
        XCTAssertNotNil(row?.downloadedAt)
        XCTAssertEqual(row?.ownerUserId, "u1")
        XCTAssertEqual(row?.portal, "https://p/api")
    }

    func testALayersOwnFormBindingWinsOverTheOlderBindingByKey() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.items["f2"] = item("f2", "form", #"{"requiredEngineVersion":3,"questions":[]}"#)
        let own = item("c1", "data_collection", #"{"mapId":"m1","formBindings":{"pts":{"formItemId":"f1"}},"layerForms":{"dl1|pts":{"formItemId":"f2"}}}"#)
        _ = try await downloader(api, db).download(own, scope: scope) { _ in }
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertEqual(layers[0].boundFormItemId, "f2", "the form lands on the layer it was bound to")
    }

    func testANullEntryForALayerMeansNoCustomFormEvenWithABindingByKey() async throws {
        let db = try FieldDatabase()
        let none = item("c1", "data_collection", #"{"mapId":"m1","formBindings":{"pts":{"formItemId":"f1"}},"layerForms":{"dl1|pts":{"formItemId":null}}}"#)
        _ = try await downloader(makeAPI(), db).download(none, scope: scope) { _ in }
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertNil(layers[0].boundFormItemId)
    }

    func testFieldAccessHidesAddWhereTheAccountCannotAddAndIsKept() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.access = CollectionFieldAccess(layers: [LayerFieldAccess(dataLayerId: "dl1", layerKey: "pts", canAdd: false, canEdit: true, canDelete: false, editRows: "all")])
        _ = try await downloader(api, db).download(collection, scope: scope) { _ in }
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertTrue(layers[0].addable, "the row keeps the layer's own setting; this person's answer is laid over it when read")
        let seen = await CollectionFieldAccess.lowerAdd(db: db, collectionId: "c1", scope: scope, layers: layers)
        XCTAssertFalse(seen[0].addable, "no Collect where the account may not add")
        let kept = CollectionFieldAccess.decode(try await db.form(id: CollectionFieldAccess.key("c1", scope: scope)))
        XCTAssertEqual(kept?.entry(dataLayerId: "dl1", layerKey: "pts")?.canEdit, true, "kept for the details sheet")
    }

    func testNoFieldAccessAnswerLeavesAddAsTheLayerSettingsSay() async throws {
        let db = try FieldDatabase()
        _ = try await downloader(makeAPI(), db).download(collection, scope: scope) { _ in }
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertTrue(layers[0].addable)
    }

    func testProvisioningFetchesSchemasAndFormsButNoRecordsAndIsNotADownload() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let final = try await downloader(api, db).download(collection, scope: scope, schemasOnly: true) { _ in }

        XCTAssertEqual(final.phase, .done)
        XCTAssertEqual(final.layers, 1)
        XCTAssertEqual(final.features, 0)
        XCTAssertEqual(final.forms, 1)
        XCTAssertTrue(api.geoJsonCalls.isEmpty, "no records are fetched")
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertEqual(layers.map(\.layerKey), ["pts"])
        XCTAssertTrue(layers[0].addable)
        let form = try await db.form(id: "f1")
        XCTAssertNotNil(form)
        let pl1 = try await db.form(id: PickListRefs.key(scope, "pl1"))
        XCTAssertNotNil(pl1)
        let features = try await db.features(collectionId: "c1", dataLayerId: "dl1", layerKey: "pts")
        XCTAssertTrue(features.isEmpty)
        let row = try await db.collection(id: "c1")
        XCTAssertNil(row?.downloadedAt, "still drawn live from the portal")
        XCTAssertEqual(row?.ownerUserId, "u1")
    }

    /// A form-first collection has no map: its layers are its targets, a target with no key is the data layer's first
    /// table, and no basemap areas are asked for.
    func testAFormFirstCollectionDownloadsItsTargetsWithNoMap() async throws {
        let db = try FieldDatabase()
        let api = StubAPI()
        api.items["dl2"] = item("dl2", "data_layer", #"""
            {"version":3,"layers":[{"id":"log","label":"Daily log","geometryType":null,"editingPolicy":"all-rows","featureCount":2,"fields":[]}]}
            """#)
        api.pages["dl2:log"] = [#"{"type":"FeatureCollection","features":[\#(feature("r1")),\#(feature("r2"))]}"#]
        api.areasError = PortalError.server(status: 500, message: "areas must not be asked for")
        let formFirst = item("cf", "data_collection", #"{"entry":"form","targets":[{"dataLayerId":"dl2"}]}"#)
        let final = try await downloader(api, db).download(formFirst, scope: scope) { _ in }

        XCTAssertEqual(final.phase, .done)
        XCTAssertTrue(final.shortfalls.isEmpty, "no areas call, so no shortfall: \(final.shortfalls)")
        let layers = try await db.layers(collectionId: "cf")
        XCTAssertEqual(layers.map(\.layerKey), ["log"])
        XCTAssertNil(layers[0].geometryType)
        XCTAssertTrue(layers[0].addable)
        let rows = try await db.features(collectionId: "cf", dataLayerId: "dl2", layerKey: "log")
        XCTAssertEqual(rows.count, 2)
        let row = try await db.collection(id: "cf")
        XCTAssertEqual(row?.mapId, "", "no map")
        XCTAssertNotNil(row?.downloadedAt)
    }

    func testACollectionWithNeitherMapNorTargetsCannotBeDownloaded() async throws {
        let db = try FieldDatabase()
        do {
            _ = try await downloader(StubAPI(), db).download(item("cz", "data_collection", #"{"entry":"form"}"#), scope: scope) { _ in }
            XCTFail("nothing to download")
        } catch OfflineDownloader.DownloadError.noMap {}
    }

    func testAFullRefreshDropsFeaturesTheServerNoLongerHas() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.head = nil // no cursor stored, so the second run pulls in full again
        let d = downloader(api, db)
        try await d.download(collection, scope: scope) { _ in }
        api.restartPaging()
        api.pages["dl1:pts"] = [#"{"type":"FeatureCollection","features":[\#(feature("g1"))]}"#]
        try await d.download(collection, scope: scope) { _ in }
        let features = try await db.features(collectionId: "c1", dataLayerId: "dl1", layerKey: "pts")
        XCTAssertEqual(features.map(\.globalId), ["g1"])
    }

    func testARefreshWithACursorPullsOnlyTheDelta() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let d = downloader(api, db)
        try await d.download(collection, scope: scope) { _ in }
        api.restartPaging()
        api.deltaPages = [LayerDeltaResponse(syncVersion: 9, changes: [
            change("g1", "update", version: 8, props: #"{"kind":"b"}"#),
            change("fid2", "delete", version: 8),
            change("g9", "create", version: 9),
        ])]
        let final = try await d.download(collection, scope: scope) { _ in }
        XCTAssertTrue(api.geoJsonCalls.isEmpty, "no full pull when a cursor is stored")
        XCTAssertEqual(api.deltaCalls.first?.since, 7)
        XCTAssertEqual(final.features, 3, "two upserts and one delete were applied")
        let features = try await db.features(collectionId: "c1", dataLayerId: "dl1", layerKey: "pts")
        let ids = Set(features.map(\.globalId))
        XCTAssertTrue(ids.contains("g1") && ids.contains("g9"))
        XCTAssertFalse(ids.contains("fid2"))
        let g1 = try XCTUnwrap(features.first { $0.globalId == "g1" })
        let props = try XCTUnwrap(JSONValue.parse(g1.featureJson))["properties"]
        XCTAssertEqual(props?["kind"]?.stringValue, "b")
        XCTAssertEqual(props?["_observation_id"]?.stringValue, "o-g1-8", "the conflict token comes with the row")
        XCTAssertEqual(props?["_edited_by"]?.stringValue, "u9")
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertEqual(layers[0].syncVersion, 9, "the engine's step names the cursor to store")
    }

    func testATruncatedDeltaPageWalksOnAndStoresTheFinalCursor() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let d = downloader(api, db)
        try await d.download(collection, scope: scope) { _ in }
        api.restartPaging()
        api.deltaPages = [
            LayerDeltaResponse(syncVersion: 12, changes: [change("g1", "update", version: 8)], truncated: true, nextSince: 8, nextAfter: "o-g1-8"),
            LayerDeltaResponse(syncVersion: 12, changes: [change("g2", "create", version: 12)]),
        ]
        try await d.download(collection, scope: scope) { _ in }
        XCTAssertEqual(api.deltaCalls.count, 2)
        XCTAssertEqual(api.deltaCalls[1].since, 8)
        XCTAssertEqual(api.deltaCalls[1].after, "o-g1-8")
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertEqual(layers[0].syncVersion, 12)
    }

    func testABadCursorFallsBackToAFullPullButATransientFailureDoesNot() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let d = downloader(api, db)
        try await d.download(collection, scope: scope) { _ in }

        api.restartPaging()
        api.deltaError = PortalError.notFound(message: "cursor gone")
        let final = try await d.download(collection, scope: scope) { _ in }
        XCTAssertEqual(api.geoJsonCalls.count, 2, "a 4xx on the cursor means pull in full and re-seed")
        XCTAssertTrue(final.shortfalls.isEmpty)

        api.restartPaging()
        api.deltaError = PortalError.server(status: 503, message: "busy")
        let failed = try await d.download(collection, scope: scope) { _ in }
        XCTAssertTrue(api.geoJsonCalls.isEmpty, "a 5xx stays a shortfall instead of pulling the layer over the same bad link")
        XCTAssertEqual(failed.shortfalls.count, 1)
        let features = try await db.features(collectionId: "c1", dataLayerId: "dl1", layerKey: "pts")
        XCTAssertEqual(features.count, 3, "what was cached stays")
    }

    // MARK: access changes on the collection's own layers

    private func ids(_ db: FieldDatabase) async throws -> Set<String> {
        Set(try await db.features(collectionId: "c1", dataLayerId: "dl1", layerKey: "pts").map(\.globalId))
    }

    func testAChangedAccessKeepsTheUpdatesComingThenReadsWholeAndRemovesWhatLeftReach() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.accessFp = "A"
        let d = downloader(api, db)
        try await d.download(collection, scope: scope) { _ in }
        let first = try await db.layers(collectionId: "c1")
        XCTAssertEqual(first.first?.syncClipFingerprint, "A")

        // The person's reach narrows: only g1 is still theirs. A colleague also added g9.
        api.accessFp = "B"
        api.restartPaging()
        api.pages["dl1:pts"] = [#"{"type":"FeatureCollection","asOf":"T1","features":[\#(feature("g1")),\#(feature("g9"))]}"#]
        api.deltaPages = [LayerDeltaResponse(syncVersion: 9, changes: [change("g9", "create", version: 9)])]
        try await d.download(collection, scope: scope) { _ in }
        XCTAssertEqual(api.deltaCalls.first?.since, 7, "the change-only updates still run first")
        let kept = try await ids(db)
        XCTAssertEqual(kept, ["g1", "g9"], "the colleague's edit arrived and what left reach is gone")
        let after = try await db.layers(collectionId: "c1")
        XCTAssertEqual(after.first?.syncClipFingerprint, "B")

        // Same access again: nothing is read whole.
        api.restartPaging()
        try await d.download(collection, scope: scope) { _ in }
        XCTAssertTrue(api.geoJsonCalls.isEmpty)
    }

    func testACutOffCheckResumesAndDeletesNothing() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.accessFp = "A"
        let d = downloader(api, db)
        try await d.download(collection, scope: scope) { _ in }
        let before = try await ids(db)

        api.accessFp = "B"
        api.restartPaging()
        api.pages["dl1:pts"] = [
            #"{"type":"FeatureCollection","asOf":"T1","nextCursor":"p2","features":[\#(feature("g1"))]}"#,
            #"{"type":"FeatureCollection","features":[\#(feature("g2"))]}"#,
        ]
        // The signal goes after the first page: the second page fails.
        api.failSecondPage = true
        let cut = try await d.download(collection, scope: scope) { _ in }
        XCTAssertFalse(cut.shortfalls.isEmpty)
        let during = try await ids(db)
        XCTAssertTrue(before.isSubset(of: during), "nothing is deleted by a read that did not finish")
        let stillA = try await db.layers(collectionId: "c1")
        XCTAssertEqual(stillA.first?.syncClipFingerprint, "A", "the new fingerprint is stored only when the read is complete")

        // Back online: the read goes on from the page it stopped at.
        api.failSecondPage = false
        api.restartPaging()
        api.pages["dl1:pts"] = [#"{"type":"FeatureCollection","features":[\#(feature("g2"))]}"#]
        try await d.download(collection, scope: scope) { _ in }
        XCTAssertEqual(api.geoJsonCalls.first?.cursor, "p2", "resumed at the saved page")
        XCTAssertEqual(api.geoJsonCalls.first?.at, "T1")
        let done = try await db.layers(collectionId: "c1")
        XCTAssertEqual(done.first?.syncClipFingerprint, "B")
        let finalIds = try await ids(db)
        XCTAssertEqual(finalIds, ["g1", "g2"])
    }

    func testACheckWhoseReadIsRefusedWithNoPortalCodeStartsOverNextTime() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.accessFp = "A"
        let d = downloader(api, db)
        try await d.download(collection, scope: scope) { _ in }

        api.accessFp = "B"
        api.restartPaging()
        api.pages["dl1:pts"] = [
            #"{"type":"FeatureCollection","asOf":"T1","nextCursor":"p2","features":[\#(feature("g1"))]}"#,
            #"{"type":"FeatureCollection","features":[\#(feature("g2"))]}"#,
        ]
        api.failSecondPage = true
        _ = try await d.download(collection, scope: scope) { _ in }

        // The snapshot is gone: a 404 with no portal code. The saved place is dropped and nothing is removed.
        api.failSecondPage = false
        api.pageErrors["dl1:pts"] = PortalError.notFound(message: "gone")
        let refused = try await d.download(collection, scope: scope) { _ in }
        XCTAssertFalse(refused.shortfalls.isEmpty)
        let kept = try await ids(db)
        XCTAssertTrue(kept.contains("g1"), "a 404 with no layer code removes nothing")

        api.pageErrors["dl1:pts"] = nil
        api.restartPaging()
        api.pages["dl1:pts"] = [#"{"type":"FeatureCollection","asOf":"T2","features":[\#(feature("g1"))]}"#]
        try await d.download(collection, scope: scope) { _ in }
        XCTAssertNil(api.geoJsonCalls.first?.cursor, "read from the start, not from the dead page")
    }

    func testAPortalThatSendsNoAccessAnswerReadsNothingWholeAndRemovesNothing() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.accessFp = nil
        let d = downloader(api, db)
        try await d.download(collection, scope: scope) { _ in }
        let before = try await ids(db)
        XCTAssertFalse(before.isEmpty)

        api.restartPaging()
        api.deltaPages = [LayerDeltaResponse(syncVersion: 9, changes: [change("g9", "create", version: 9)])]
        try await d.download(collection, scope: scope) { _ in }
        XCTAssertTrue(api.geoJsonCalls.isEmpty, "no whole read without an access answer")
        let after = try await ids(db)
        XCTAssertTrue(before.isSubset(of: after))
        XCTAssertTrue(after.contains("g9"))
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertEqual(layers.first?.syncVersion, 9, "the cursor moved on")
    }

    func testACompletedCheckTakesTheCursorBackSoTheNextSyncReplaysWhatChangedMeanwhile() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.accessFp = "A"
        let d = downloader(api, db)
        try await d.download(collection, scope: scope) { _ in }

        // The check starts with the portal at version 7 and is cut off after its first page.
        api.accessFp = "B"
        api.restartPaging()
        api.pages["dl1:pts"] = [#"{"type":"FeatureCollection","asOf":"T1","nextCursor":"p2","features":[\#(feature("g1"))]}"#]
        api.failSecondPage = true
        _ = try await d.download(collection, scope: scope) { _ in }

        // Meanwhile the portal moves on to version 9. The check finishes from its older snapshot.
        api.failSecondPage = false
        api.head = 9
        api.restartPaging()
        api.pages["dl1:pts"] = [#"{"type":"FeatureCollection","features":[\#(feature("g2"))]}"#]
        api.deltaPages = [LayerDeltaResponse(syncVersion: 9, changes: [change("g2", "delete", version: 8)])]
        _ = try await d.download(collection, scope: scope) { _ in }
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertEqual(layers.first?.syncVersion, 7, "the cursor is back where the check began")

        // The next sync replays version 8: the row the old snapshot still showed is gone.
        api.restartPaging()
        api.deltaPages = [LayerDeltaResponse(syncVersion: 9, changes: [change("g2", "delete", version: 8)])]
        _ = try await d.download(collection, scope: scope) { _ in }
        let finalIds = try await ids(db)
        XCTAssertFalse(finalIds.contains("g2"))
    }

    func testOnlyThePortalsOwnRefusalRemovesALayersRows() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let d = downloader(api, db)
        try await d.download(collection, scope: scope) { _ in }
        let before = try await ids(db)

        // A proxy's own 403 page, a suspended organization and an older portal's bare 403 keep the rows.
        for refusal in [PortalError.auth(status: 403, message: "Forbidden", code: nil),
                        PortalError.auth(status: 403, message: "suspended", code: "org_suspended"),
                        PortalError.notFound(message: "<html>")] {
            api.restartPaging()
            api.deltaError = refusal
            _ = try await d.download(collection, scope: scope) { _ in }
            let kept = try await ids(db)
            XCTAssertEqual(kept, before)
        }

        api.restartPaging()
        api.deltaError = PortalError.auth(status: 403, message: "No access.", code: "layer_not_readable")
        _ = try await d.download(collection, scope: scope) { _ in }
        let gone = try await ids(db)
        XCTAssertTrue(gone.isEmpty, "the portal says this layer is no longer yours to read")
    }

    func testABareNotFoundOnTheLayerItemKeepsTheLayerAgainstAPortalThatSendsCodes() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let d = downloader(api, db, portalSendsLayerCodes: true)
        try await d.download(collection, scope: scope) { _ in }
        let before = try await ids(db)
        XCTAssertFalse(before.isEmpty)

        // A proxy's 404 page, or another code, keeps the layer and its rows.
        for refusal in [PortalError.notFound(message: "<html>"),
                        PortalError.notFound(message: "gone", code: "something_else")] {
            api.restartPaging()
            api.itemErrors["dl1"] = refusal
            _ = try await d.download(collection, scope: scope) { _ in }
            let kept = try await ids(db)
            XCTAssertEqual(kept, before)
            let layers = try await db.layers(collectionId: "c1")
            XCTAssertEqual(layers.count, 1, "the layer stays")
        }

        // The portal's own "layer not found" on the item drops it.
        api.restartPaging()
        api.itemErrors["dl1"] = PortalError.notFound(message: "gone", code: "layer_not_found")
        let done = try await d.download(collection, scope: scope) { _ in }
        XCTAssertTrue(done.shortfalls.contains { $0.contains("no longer available") })
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertTrue(layers.isEmpty)
    }

    func testABareNotFoundOnTheLayerItemStillDropsTheLayerAgainstAnOlderPortal() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let d = downloader(api, db, portalSendsLayerCodes: false)
        try await d.download(collection, scope: scope) { _ in }
        api.restartPaging()
        api.itemErrors["dl1"] = PortalError.notFound(message: "Item not found")
        _ = try await d.download(collection, scope: scope) { _ in }
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertTrue(layers.isEmpty, "an older portal never sends the code, so a 404 is all there is")
    }

    private func unsent() -> QueueRecord {
        QueueRecord(id: "q1", collectionId: "c1", op: "insert", dataLayerId: "dl1", layerKey: "pts", globalId: "g-unsent",
                    geometryJson: nil, propertiesJson: "{}", queuedAt: "2026-12-28T10:00:00Z", schemaHash: "hash16",
                    syncStatus: "pending", failureJson: nil, lastAttemptAt: nil, retryCount: nil, ownerUserId: scope.userId,
                    baseObservationId: nil, conflictCurrentJson: nil, portal: scope.portal, mayHaveReachedServer: false, label: nil)
    }

    func testALayerThePortalSaysIsGoneKeepsItsRecordWhileUnsentWorkNamesItAndComesBackWithAccess() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let d = downloader(api, db, portalSendsLayerCodes: true)
        try await d.download(collection, scope: scope) { _ in }
        let before = try await ids(db)
        let row = unsent()
        try await db.queue.write { try row.save($0) }

        api.restartPaging()
        api.deltaError = PortalError.notFound(message: "gone", code: "layer_not_found")
        let done = try await d.download(collection, scope: scope) { _ in }
        let rows = try await ids(db)
        XCTAssertTrue(rows.isEmpty, "its rows are gone")
        XCTAssertTrue(done.shortfalls.contains { $0.contains("no longer available") })
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertEqual(layers.count, 1, "the layer the unsent record belongs to keeps its record, so the record keeps its name")
        let queued = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(queued.map(\.id), ["q1"], "the unsent record is kept")

        // Access comes back: the next refresh reads the layer again and the record can still be sent.
        api.restartPaging()
        api.deltaError = nil
        _ = try await d.download(collection, scope: scope) { _ in }
        let back = try await ids(db)
        XCTAssertEqual(back, before, "the rows are back")
        let after = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(after.first?.syncStatus, "pending")
    }

    func testALayerThePortalSaysIsGoneDisappearsWholeOnceNothingWaitsOnItAndComesBackWithAccess() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let d = downloader(api, db, portalSendsLayerCodes: true)
        try await d.download(collection, scope: scope) { _ in }
        let before = try await ids(db)
        api.restartPaging()
        api.deltaError = PortalError.notFound(message: "gone", code: "layer_not_found")
        let done = try await d.download(collection, scope: scope) { _ in }
        let rows = try await ids(db)
        XCTAssertTrue(rows.isEmpty, "its rows are gone")
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertTrue(layers.isEmpty, "and so is the layer, with its name in the list")
        XCTAssertTrue(done.shortfalls.contains { $0.contains("no longer available") })

        api.restartPaging()
        api.deltaError = nil
        _ = try await d.download(collection, scope: scope) { _ in }
        let restored = try await db.layers(collectionId: "c1")
        XCTAssertEqual(restored.count, 1, "the layer is listed again")
        let back = try await ids(db)
        XCTAssertEqual(back, before, "and its rows are back")
    }

    func testRemovingALayerRecordNeverTouchesUnsentWork() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        try await downloader(api, db).download(collection, scope: scope) { _ in }
        let row = unsent()
        try await db.queue.write { try row.save($0) }
        try await db.deleteLayer(collectionId: "c1", dataLayerId: "dl1", layerKey: "pts")
        let queued = try await db.queuedRows(collectionId: "c1")
        XCTAssertEqual(queued.map(\.id), ["q1"], "no foreign key or cascade reaches the queue")
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertTrue(layers.isEmpty)
    }

    func testALayerKeepsItsRecordWhileAQueuedAttachmentDeleteNamesIt() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let d = downloader(api, db, portalSendsLayerCodes: true)
        try await d.download(collection, scope: scope) { _ in }
        let pending = AttachmentDeleteRecord(id: "a1", collectionId: "c1", dataLayerId: "dl1", layerKey: "pts", globalId: "g1",
                                             fileName: "photo.jpg", mimeType: "image/jpeg", queuedAt: "2026-12-28T10:00:00Z",
                                             ownerUserId: scope.userId, portal: scope.portal)
        try await db.enqueueAttachmentDelete(pending)
        api.restartPaging()
        api.deltaError = PortalError.notFound(message: "gone", code: "layer_not_found")
        _ = try await d.download(collection, scope: scope) { _ in }
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertEqual(layers.count, 1, "a delete still waiting to be sent keeps the layer's record")
        let deletes = try await db.attachmentDeletes(collectionId: "c1")
        XCTAssertEqual(deletes.map(\.id), ["a1"])
    }

    func testAFreshReadOfThePortalInfoChangesOnlyTheVersion() {
        let stored = PortalInfo(name: "P", version: "2.6.0", api: .init(baseUrl: "https://p.example/api"),
                                auth: .init(type: "oidc", issuer: "https://auth.example/realms/a", providerOnly: "corp"))
        let fresh = PortalInfo(name: "P", version: "2.7.1", api: .init(baseUrl: "https://p.example/api"),
                               auth: .init(type: "oidc", issuer: "https://other.example/realms/b"))
        let merged = stored.withVersion(of: fresh)
        XCTAssertEqual(merged.version, "2.7.1")
        XCTAssertEqual(merged.auth.issuer, "https://auth.example/realms/a", "the sign-in server stays what was confirmed at sign-in")
        XCTAssertEqual(merged.auth.providerOnly, "corp")
        XCTAssertEqual(stored.withVersion(of: stored), stored)
    }

    func testThePhoneKnowsFromTheVersionWhetherThePortalSendsTheLayerCodes() {
        for v in ["2.7.0", "2.7.1", "2.10.0", "3.0.0", "v2.8.0-rc1"] { XCTAssertTrue(DownloadRules.sendsLayerCodes(v), v) }
        for v in ["2.6.9", "2.1.2", "1.9.0", "dev", ""] { XCTAssertFalse(DownloadRules.sendsLayerCodes(v), v) }
        XCTAssertFalse(DownloadRules.sendsLayerCodes(nil))
        let bare = PortalError.notFound(message: "Item not found")
        XCTAssertTrue(DownloadRules.itemLookupDropsLayer(bare, portalSendsLayerCodes: false))
        XCTAssertFalse(DownloadRules.itemLookupDropsLayer(bare, portalSendsLayerCodes: true))
        XCTAssertTrue(DownloadRules.itemLookupDropsLayer(PortalError.notFound(message: "gone", code: "layer_not_found"), portalSendsLayerCodes: true))
        XCTAssertFalse(DownloadRules.itemLookupDropsLayer(PortalError.auth(status: 403, message: "no", code: nil), portalSendsLayerCodes: false))
    }

    func testReadyPackagesAreDownloadedOnceAndRefreshedWhenTheBuildChanges() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.areas = [area("a1", package: "p1"), area("a2", package: nil), area("a3", package: "p3", status: "building")]
        let d = downloader(api, db)
        try await d.download(collection, scope: scope) { _ in }
        XCTAssertEqual(api.packageDownloads, ["p1"], "only a ready package")
        let stored = try await db.packages(collectionId: "c1")
        XCTAssertEqual(stored.map(\.packageId), ["p1"])
        XCTAssertFalse(stored[0].filePath.hasPrefix("/"), "stored relative to the support directory")
        XCTAssertTrue(FileManager.default.fileExists(atPath: stored[0].fileURL(in: packageDir).path))
        XCTAssertGreaterThan(stored[0].sizeBytes, 0)

        try await d.download(collection, scope: scope) { _ in }
        XCTAssertEqual(api.packageDownloads, ["p1"], "the same build with its file in place is not fetched again")

        api.areas = [area("a1", package: "p1b")]
        try await d.download(collection, scope: scope) { _ in }
        XCTAssertEqual(api.packageDownloads, ["p1", "p1b"])
        let after = try await db.packages(collectionId: "c1")
        XCTAssertEqual(after.map(\.packageId), ["p1b"])
        XCTAssertEqual(try String(contentsOf: after[0].fileURL(in: packageDir), encoding: .utf8), "pmtiles-p1b")
    }

    func testAMovedAppContainerDoesNotOrphanThePackages() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.areas = [area("a1", package: "p1")]
        try await downloader(api, db).download(collection, scope: scope) { _ in }
        // An app update gives the container a new path; the files move with it.
        let moved = FileManager.default.temporaryDirectory.appendingPathComponent("gg-moved-" + UUID().uuidString, isDirectory: true)
        try FileManager.default.moveItem(at: packageDir, to: moved)
        var tick = 100
        let engine = try FieldEngine.load()
        let after = OfflineDownloader(api: api, db: db, supportDir: moved, schemaHash: { _ in "hash16" },
                                      deltaNext: { try await engine.callJSON("sync.deltaNext", $0) },
                                      clock: { tick += 1; return Date(timeIntervalSince1970: 1_800_000_000 + Double(tick) * 10) })
        try await after.download(collection, scope: scope) { _ in }
        XCTAssertEqual(api.packageDownloads, ["p1"], "the package is found at the new location, not fetched again")
    }

    func testAPackageFailureIsAShortfallAndTheAreasListFailureToo() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.areas = [area("a1", package: "p1")]
        api.packageError = PortalError.server(status: 500, message: "disk")
        var final = try await downloader(api, db).download(collection, scope: scope) { _ in }
        XCTAssertTrue(final.shortfalls.contains { $0.hasPrefix("package Area a1:") })
        let row = try await db.collection(id: "c1")
        XCTAssertNotNil(row?.downloadedAt, "the features arrived, so it is downloaded")

        api.areasError = PortalError.server(status: 500, message: "down")
        final = try await downloader(api, db).download(collection, scope: scope) { _ in }
        XCTAssertTrue(final.shortfalls.contains { $0.hasPrefix("basemap areas:") })
    }

    func testAFailedLayerIsAShortfallAndDoesNotClaimADownload() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.pageErrors["dl1:pts"] = PortalError.server(status: 503, message: "busy")
        let final = try await downloader(api, db).download(collection, scope: scope) { _ in }
        XCTAssertEqual(final.shortfalls.count, 1)
        XCTAssertTrue(final.shortfalls[0].hasPrefix("Points:"))
        XCTAssertEqual(final.forms, 1, "the rest of the run carries on")
        let row = try await db.collection(id: "c1")
        XCTAssertNil(row?.downloadedAt, "no layer arrived, so it is not downloaded")
    }

    private final class RecordingKeeper: PictureKeeper, @unchecked Sendable {
        var kept: [(String, [String])] = []
        func keep(collectionId: String, addresses: [String]) async { kept.append((collectionId, addresses)) }
        func forget(collectionId: String, accountKey: String) async {}
    }

    func testAFormThatCouldNotBeReadLeavesTheCollectionsPictureEntryAlone() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let questions = #"{"requiredEngineVersion":3,"questions":[{"type":"image-display","imageUrl":"https://x/1.png"}]}"#
        api.items["f1"] = item("f1", "form", questions)
        let keeper = RecordingKeeper()
        let engineDownloader = OfflineDownloader(api: api, db: db, supportDir: packageDir, schemaHash: { _ in "hash16" },
                                             deltaNext: { try await (try! FieldEngine.load()).callJSON("sync.deltaNext", $0) },
                                             pictures: keeper)
        _ = try await engineDownloader.download(collection, scope: scope) { _ in }
        XCTAssertEqual(keeper.kept.count, 1)
        XCTAssertEqual(keeper.kept.first?.1, ["https://x/1.png"])

        // A re-download where the form cannot be read: the old entry is left as it was, not replaced by an empty one.
        api.itemErrors["f1"] = PortalError.server(status: 503, message: "busy")
        let final = try await engineDownloader.download(collection, scope: scope) { _ in }
        XCTAssertTrue(final.shortfalls.contains { $0.hasPrefix("form ") })
        XCTAssertEqual(keeper.kept.count, 1, "no second keep")
    }

    func testLiveCaptureProvisioningKeepsNoPicturesAndLeavesAnEntryAlone() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.items["f1"] = item("f1", "form", #"{"requiredEngineVersion":3,"questions":[{"type":"image-display","imageUrl":"https://x/1.png"}]}"#)
        let keeper = RecordingKeeper()
        let d = OfflineDownloader(api: api, db: db, supportDir: packageDir, schemaHash: { _ in "hash16" },
                                  deltaNext: { try await (try! FieldEngine.load()).callJSON("sync.deltaNext", $0) }, pictures: keeper)
        _ = try await d.download(collection, scope: scope, schemasOnly: true) { _ in }
        XCTAssertTrue(keeper.kept.isEmpty, "a collection drawn live from the portal keeps no pictures")
        let form = try await db.form(id: "f1")
        XCTAssertNotNil(form, "its forms are stored all the same")
    }

    func testAnotherAccountsCopyIsDroppedFirst() async throws {
        let db = try FieldDatabase()
        try await db.upsert(CollectionRecord(id: "c1", title: "old", mapId: "m1", dataJson: "{}", downloadedAt: "2026-01-01T00:00:00Z",
                                             ownerUserId: "someone-else", portal: "https://p/api"))
        try await db.upsert(FeatureRecord(collectionId: "c1", dataLayerId: "dl1", layerKey: "pts", globalId: "theirs",
                                          featureJson: "{}", cachedAt: "2026-01-01T00:00:00Z"))
        let api = makeAPI()
        api.pageErrors["dl1:pts"] = PortalError.server(status: 503, message: "busy")
        try await downloader(api, db).download(collection, scope: scope) { _ in }
        let theirs = try await db.features(collectionId: "c1", dataLayerId: "dl1", layerKey: "pts")
        XCTAssertTrue(theirs.isEmpty, "nothing the other account could read is carried over")
        let row = try await db.collection(id: "c1")
        XCTAssertEqual(row?.ownerUserId, "u1")
        XCTAssertNil(row?.downloadedAt, "the other account's stamp is not inherited")
    }

    func testAnUnreachableLayerItemKeepsThePriorLayerRow() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let d = downloader(api, db)
        try await d.download(collection, scope: scope) { _ in }
        api.restartPaging()
        api.itemErrors["dl1"] = PortalError.server(status: 503, message: "busy")
        let final = try await d.download(collection, scope: scope) { _ in }
        XCTAssertTrue(final.shortfalls.contains { $0.hasPrefix("layer dl1") })
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertEqual(layers.map(\.layerKey), ["pts"], "a weak signal does not take the layer off the device")
        let features = try await db.features(collectionId: "c1", dataLayerId: "dl1", layerKey: "pts")
        XCTAssertEqual(features.count, 3)
    }

    func testALimitedLayerKeepsItsBoxWhenItsItemCannotBeRead() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.items["dl1"] = item("dl1", "data_layer", #"""
            {"version":3,"layers":[{"id":"pts","label":"Points","geometryType":"Point","featureCount":60000,"fields":[]}]}
            """#)
        let c = item("c1", "data_collection", #"{"mapId":"m1","offlineAreas":[{"bbox":[0,0,1,1]}]}"#)
        let d = downloader(api, db)
        try await d.download(c, scope: scope) { _ in }
        api.restartPaging()
        api.itemErrors["dl1"] = PortalError.server(status: 500, message: "busy")
        try await d.download(c, scope: scope) { _ in }
        XCTAssertTrue(api.geoJsonCalls.isEmpty, "the cache covers what is wanted, so it refreshes by delta")
        XCTAssertEqual(api.deltaCalls.first?.bbox, [0, 0, 1, 1], "the cached box is kept, not the whole layer")
    }

    func testAGoneLayerItemIsDroppedAndItsFeaturesPruned() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let d = downloader(api, db)
        try await d.download(collection, scope: scope) { _ in }
        api.items["dl1"] = nil
        let final = try await d.download(collection, scope: scope) { _ in }
        XCTAssertTrue(final.shortfalls.contains { $0.contains("no longer available") })
        let layerCount = try await db.layerCount(collectionId: "c1")
        let featureCount = try await db.featureCount(collectionId: "c1")
        XCTAssertEqual(layerCount, 0)
        XCTAssertEqual(featureCount, 0)
    }

    func testALargeLayerIsLimitedToTheOfflineAreas() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        api.items["dl1"] = item("dl1", "data_layer", #"""
            {"version":3,"layers":[{"id":"pts","label":"Points","geometryType":"Point","featureCount":60000,"fields":[]}]}
            """#)
        let c = item("c1", "data_collection", #"""
            {"mapId":"m1","offlineAreas":[{"bbox":[0,0,1,1]},{"bbox":[2,2,3,4]}]}
            """#)
        let final = try await downloader(api, db).download(c, scope: scope) { _ in }
        XCTAssertEqual(api.geoJsonCalls[0].bbox, [0, 0, 3, 4])
        XCTAssertEqual(final.limitedLayers, ["Points"])
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertEqual(DownloadRules.decodeBox(layers[0].syncBboxJson), [0, 0, 3, 4])
    }

    // MARK: rules

    func testEnvelopeAndBoxRules() throws {
        let data = JSONValue.parse(#"{"offlineAreas":[{"bbox":[0,0,1,1]},{"bbox":[5,5,4,4]},{"bbox":"bad"},{"bbox":[-1,2,0.5,3]}]}"#)
        XCTAssertEqual(DownloadRules.offlineAreaEnvelope(data), [-1, 0, 1, 3], "inverted and malformed boxes are skipped")
        XCTAssertNil(DownloadRules.offlineAreaEnvelope(JSONValue.parse("{}")))
        XCTAssertNil(DownloadRules.fullPullBox(featureCount: 50_000, envelope: [0, 0, 1, 1]), "at the limit is still whole")
        XCTAssertEqual(DownloadRules.fullPullBox(featureCount: 50_001, envelope: [0, 0, 1, 1]), [0, 0, 1, 1])
        XCTAssertNil(DownloadRules.fullPullBox(featureCount: nil, envelope: [0, 0, 1, 1]))
        XCTAssertEqual(DownloadRules.decodeBox(DownloadRules.encodeBox([1, 2, 3, 4])), [1, 2, 3, 4])
    }

    func testCoversAndFallbackRules() {
        XCTAssertTrue(DownloadRules.covers(have: nil, want: [0, 0, 1, 1]))
        XCTAssertFalse(DownloadRules.covers(have: [0, 0, 1, 1], want: nil))
        XCTAssertTrue(DownloadRules.covers(have: [0, 0, 2, 2], want: [0.5, 0.5, 1, 1]))
        XCTAssertFalse(DownloadRules.covers(have: [0, 0, 1, 1], want: [0.5, 0.5, 2, 2]))
        XCTAssertTrue(DownloadRules.shouldFallbackToFull(DeltaStalled()))
        // A table under an area-limited share deltas only while its clip fingerprint holds.
        XCTAssertFalse(DownloadRules.clipChanged(storedFingerprint: "abc123", serverFingerprint: "abc123"))
        XCTAssertTrue(DownloadRules.clipChanged(storedFingerprint: "abc123", serverFingerprint: "def456"))
        XCTAssertTrue(DownloadRules.clipChanged(storedFingerprint: nil, serverFingerprint: "abc123"))
        XCTAssertTrue(DownloadRules.clipChanged(storedFingerprint: "abc123", serverFingerprint: nil))
        XCTAssertFalse(DownloadRules.clipChanged(storedFingerprint: nil, serverFingerprint: nil))
        XCTAssertTrue(DownloadRules.shouldFallbackToFull(PortalError.notFound(message: "")))
        // The portal's own answer that the layer is gone or not readable: a whole read would only meet it again.
        XCTAssertFalse(DownloadRules.shouldFallbackToFull(PortalError.notFound(message: "", code: "layer_not_found")))
        XCTAssertFalse(DownloadRules.shouldFallbackToFull(PortalError.auth(status: 403, message: "", code: "layer_not_readable")))
        XCTAssertTrue(DownloadRules.shouldFallbackToFull(PortalError.validation(status: 400, message: "")))
        XCTAssertFalse(DownloadRules.shouldFallbackToFull(PortalError.auth(status: 401, message: "", code: nil)))
        XCTAssertFalse(DownloadRules.shouldFallbackToFull(PortalError.rateLimit(status: 429, message: "", retryAfterSeconds: nil)))
        XCTAssertFalse(DownloadRules.shouldFallbackToFull(PortalError.server(status: 503, message: "")))
        XCTAssertFalse(DownloadRules.shouldFallbackToFull(URLError(.timedOut)))
    }

    func testStampsDifferAndStableIdIsStable() throws {
        let now = Date(timeIntervalSince1970: 1_800_000_000)
        let run = DownloadRules.stamp(now)
        XCTAssertNotEqual(DownloadRules.fullPullStamp(now: now, runStamp: run), run)
        XCTAssertEqual(DownloadRules.fullPullStamp(now: now.addingTimeInterval(5), runStamp: run), DownloadRules.stamp(now.addingTimeInterval(5)))
        let f = try XCTUnwrap(JSONValue.parse(feature(nil)))
        XCTAssertEqual(DownloadRules.stableId(f), DownloadRules.stableId(f))
        XCTAssertTrue(DownloadRules.stableId(f).hasPrefix("synth:"))
        XCTAssertEqual(DownloadRules.stableId(f).count, "synth:".count + 8)
    }

    func testPickListRefsFollowAndroid() throws {
        let fields = #"[{"name":"a","domain":{"type":"coded-value-ref","pickListItemId":"p1"}},{"name":"b","domain":{"type":"range"}},{"name":"c"}]"#
        XCTAssertEqual(PickListRefs.fromFields(fields), ["p1"])
        XCTAssertEqual(PickListRefs.fromFields("not json"), [])
        let qs = JSONValue.parse(#"[{"pickListId":"p2"},{"children":[{"pickListId":"p3"}]}]"#)
        XCTAssertEqual(PickListRefs.fromQuestions(qs), ["p2", "p3"])
        let me = AccountScope(userId: "u1", portal: "https://p/api")
        XCTAssertEqual(PickListRefs.key(me, "p1"), "plist/\(me.portal)/u1/p1")
        XCTAssertNotEqual(PickListRefs.key(me, "p1"), PickListRefs.key(AccountScope(userId: "u2", portal: "https://p/api"), "p1"), "another person")
        XCTAssertNotEqual(PickListRefs.key(me, "p1"), PickListRefs.key(AccountScope(userId: "u1", portal: "https://q/api"), "p1"), "another portal")
    }

    func testSchemaHashComesFromTheEngine() async throws {
        let engine = try FieldEngine.load()
        let fields = try XCTUnwrap(JSONValue.parse(#"[{"name":"a","type":"string"}]"#))
        let h = try await engine.schemaHash(fields: fields)
        XCTAssertEqual(h.count, 16)
        let again = try await engine.schemaHash(fields: fields)
        XCTAssertEqual(h, again)
    }
}
