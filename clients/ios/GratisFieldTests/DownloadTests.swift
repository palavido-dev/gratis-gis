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
    var head: Int64? = 7
    private(set) var geoJsonCalls: [(cursor: String?, at: String?, bbox: Box?, collection: String?)] = []
    private var served: [String: Int] = [:]

    func getItem(id: String) async throws -> ItemSummary {
        if let e = itemErrors[id] { throw e }
        guard let i = items[id] else { throw PortalError.notFound(message: "no \(id)") }
        return i
    }

    func getLayerGeoJson(dataLayerId: String, layerKey: String, bbox: Box?, limit: Int?,
                         cursor: String?, at: String?, dataCollectionId: String?) async throws -> Data {
        let key = "\(dataLayerId):\(layerKey)"
        geoJsonCalls.append((cursor, at, bbox, dataCollectionId))
        if let e = pageErrors[key] { throw e }
        let n = served[key, default: 0]
        served[key] = n + 1
        let list = pages[key] ?? []
        return Data(list[min(n, list.count - 1)].utf8)
    }

    func layerHeadVersion(dataLayerId: String, layerKey: String) async throws -> Int64 {
        guard let head else { throw PortalError.server(status: 500, message: "no head") }
        return head
    }

    func restartPaging() { served = [:]; geoJsonCalls = [] }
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

    private func downloader(_ api: StubAPI, _ db: FieldDatabase) -> OfflineDownloader {
        var tick = 0
        return OfflineDownloader(api: api, db: db, schemaHash: { _ in "hash16" }, clock: {
            tick += 1
            return Date(timeIntervalSince1970: 1_800_000_000 + Double(tick) * 10)
        })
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
        let pl1 = try await db.form(id: "picklist:pl1")
        let pl2 = try await db.form(id: "picklist:pl2")
        XCTAssertNotNil(pl1, "named by a layer field")
        XCTAssertNotNil(pl2, "named by a form question inside a group")

        let row = try await db.collection(id: "c1")
        XCTAssertNotNil(row?.downloadedAt)
        XCTAssertEqual(row?.ownerUserId, "u1")
        XCTAssertEqual(row?.portal, "https://p/api")
    }

    func testRefreshDropsFeaturesTheServerNoLongerHas() async throws {
        let db = try FieldDatabase()
        let api = makeAPI()
        let d = downloader(api, db)
        try await d.download(collection, scope: scope) { _ in }
        api.restartPaging()
        api.pages["dl1:pts"] = [#"{"type":"FeatureCollection","features":[\#(feature("g1"))]}"#]
        try await d.download(collection, scope: scope) { _ in }
        let features = try await db.features(collectionId: "c1", dataLayerId: "dl1", layerKey: "pts")
        XCTAssertEqual(features.map(\.globalId), ["g1"])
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
        XCTAssertEqual(api.geoJsonCalls.first?.bbox, [0, 0, 1, 1], "the cached box is kept, not the whole layer")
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
        XCTAssertEqual(PickListRefs.key("p1"), "picklist:p1")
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
