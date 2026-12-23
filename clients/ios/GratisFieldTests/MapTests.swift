// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class MapTests: XCTestCase {
    private func json(_ text: String) -> JSONValue { JSONValue.parse(text)! }

    // MARK: descriptors

    func testParseMapItemKeepsOnlyDataLayersInOrder() {
        let data = json(#"""
            {"basemap":"bm1","layers":[
              {"title":"Hydrants","visible":false,"source":{"kind":"data-layer","itemId":"dl1","layerKey":"a"},"style":{"x":1},"opacity":0.5},
              {"source":{"kind":"raster","itemId":"img"}},
              {"source":{"kind":"data-layer","itemId":"dl2","layerKey":"b"}},
              {"source":{"kind":"data-layer","itemId":"dl3"}}
            ]}
            """#)
        let parsed = MapDescriptors.parseMapItem(data: data)
        XCTAssertEqual(parsed.basemapItemId, "bm1")
        XCTAssertEqual(parsed.layers.map(\.layerKey), ["a", "b"], "imagery and an entry with no layer key are not drawn")
        XCTAssertEqual(parsed.layers[0].title, "Hydrants")
        XCTAssertFalse(parsed.layers[0].visible)
        XCTAssertTrue(parsed.layers[1].visible, "visible defaults to on")
        XCTAssertNotNil(parsed.layers[0].look?["style"])
        XCTAssertEqual(parsed.layers[0].look?["opacity"]?.doubleValue, 0.5)
        XCTAssertNil(parsed.layers[1].look)
        XCTAssertNil(MapDescriptors.parseMapItem(data: json(#"{"basemap":""}"#)).basemapItemId)
    }

    func testMapWithNoBasemapTakesThePortalDefault() {
        func item(_ id: String, _ data: String) -> ItemSummary { ItemSummary(id: id, title: id, type: "basemap", data: json(data)) }
        let hosted = item("hosted", #"{"kind":"style-url","styleUrl":"https://s/style.json"}"#)
        let sat = item("sat", #"{"kind":"tile-url","tileUrl":"https://t/{z}/{x}/{y}","seededKey":"satellite"}"#)
        let osm = item("osm", #"{"kind":"tile-url","tileUrl":"https://o/{z}/{x}/{y}.png","seededKey":"osm"}"#)
        XCTAssertEqual(MapDescriptors.defaultBasemapItem(items: [hosted, sat, osm])?.id, "osm")
        XCTAssertEqual(MapDescriptors.defaultBasemapItem(items: [hosted, sat])?.id, "sat", "any seeded one next")
        XCTAssertEqual(MapDescriptors.defaultBasemapItem(items: [hosted])?.id, "hosted")
        XCTAssertNil(MapDescriptors.defaultBasemapItem(items: [item("w", #"{"kind":"wms"}"#)]))
    }

    func testParseBasemapItemFollowsAndroid() {
        let raster = MapDescriptors.parseBasemapItem(data: json(#"{"kind":"tile-url","tileUrl":"https://t/{z}/{x}/{y}.png","attribution":"<a href=\"x\">OSM</a> contributors"}"#))
        XCTAssertEqual(raster?.tileUrl, "https://t/{z}/{x}/{y}.png")
        XCTAssertEqual(raster?.attribution, "OSM contributors", "markup is stripped")
        let keyed = MapDescriptors.parseBasemapItem(data: json(#"{"kind":"tile-url","keyed":{"provider":"x"},"tileUrl":"https://t/{key}","resolvedTileUrl":"https://t/abc"}"#))
        XCTAssertEqual(keyed?.tileUrl, "https://t/abc", "a keyed basemap draws only from the copy the server filled the key into")
        XCTAssertNil(MapDescriptors.parseBasemapItem(data: json(#"{"kind":"tile-url","keyed":{"p":1},"tileUrl":"https://t/{key}"}"#)), "no resolved copy, no basemap")
        XCTAssertNil(MapDescriptors.parseBasemapItem(data: json(#"{"kind":"tile-url","tileUrl":"pmtiles://https://x/a.pmtiles"}"#)))
        XCTAssertEqual(MapDescriptors.parseBasemapItem(data: json(#"{"kind":"style-url","styleUrl":"https://s/style.json"}"#))?.styleUrl, "https://s/style.json")
        // A hosted style with relative addresses is drawn from the portal's absolute copy.
        XCTAssertEqual(
            MapDescriptors.parseBasemapItem(data: json(#"{"kind":"style-url","styleUrl":"/api/portal/storage/private/item-file/x"}"#), itemId: "b", apiBase: "https://phone.example:8443/api/")?.styleUrl,
            "https://phone.example:8443/api/basemaps/b/native-style")
        XCTAssertEqual(
            MapDescriptors.parseBasemapItem(data: json(#"{"kind":"style-url","styleUrl":"https://s/style.json"}"#), itemId: "b", apiBase: "https://phone.example/api")?.styleUrl,
            "https://s/style.json", "an absolute style is used as it is")
        XCTAssertNil(MapDescriptors.parseBasemapItem(data: json(#"{"kind":"wms","url":"https://w"}"#)), "WMS is not drawn")
        XCTAssertNil(MapDescriptors.parseBasemapItem(data: nil))
    }

    func testOrderLayersFollowsTheWebMapThenAppendsTheRest() {
        let refs = [
            MapLayerRef(dataLayerId: "d1", layerKey: "a", title: "Top", visible: true, look: nil),
            MapLayerRef(dataLayerId: "d9", layerKey: "gone", title: nil, visible: true, look: nil),
            MapLayerRef(dataLayerId: "d2", layerKey: "tbl", title: nil, visible: true, look: nil),
            MapLayerRef(dataLayerId: "d1", layerKey: "a", title: "Dup", visible: false, look: nil),
            MapLayerRef(dataLayerId: "d3", layerKey: "c", title: " ", visible: false, look: nil),
        ]
        let local = [
            LocalLayer(dataLayerId: "d3", layerKey: "c", label: "Parcels", geometryType: "Polygon"),
            LocalLayer(dataLayerId: "d1", layerKey: "a", label: "Points", geometryType: "Point"),
            LocalLayer(dataLayerId: "d2", layerKey: "tbl", label: "A table", geometryType: nil),
            LocalLayer(dataLayerId: "d4", layerKey: "z", label: "Zeta", geometryType: "LineString"),
            LocalLayer(dataLayerId: "d5", layerKey: "y", label: "Alpha", geometryType: "MultiPolygon"),
        ]
        let specs = MapDescriptors.orderLayers(refs: refs, local: local)
        XCTAssertEqual(specs.map(\.id), ["d1/a", "d3/c", "d5/y", "d4/z"], "web map order, then the rest by label; the table and the missing layer are dropped")
        XCTAssertEqual(specs[0].title, "Top")
        XCTAssertEqual(specs[1].title, "Parcels", "a blank title falls back to the layer's label")
        XCTAssertFalse(specs[1].visible)
        XCTAssertEqual(specs.map(\.color), Array(LayerStyle.palette.prefix(4)), "the colour follows the place among the drawn layers")
        XCTAssertEqual(specs.map(\.kind), [.point, .polygon, .polygon, .line])
        XCTAssertEqual(specs[1].styleLayerIds, ["gg-fill:d3/c", "gg-outline:d3/c"])
    }

    func testBasemapDeepestImageryLevel() throws {
        let url = "https://t/{z}/{x}/{y}.png"
        XCTAssertEqual(MapDescriptors.parseBasemapItem(data: json(#"{"kind":"tile-url","tileUrl":"\#(url)","imageryMaxZoom":16}"#))?.maxZoom, 16)
        // An older portal sends nothing, and a value that is not a sane level is ignored.
        XCTAssertNil(MapDescriptors.parseBasemapItem(data: json(#"{"kind":"tile-url","tileUrl":"\#(url)"}"#))?.maxZoom)
        XCTAssertNil(MapDescriptors.parseBasemapItem(data: json(#"{"kind":"tile-url","tileUrl":"\#(url)","imageryMaxZoom":"deep"}"#))?.maxZoom)
        XCTAssertNil(MapDescriptors.parseBasemapItem(data: json(#"{"kind":"tile-url","tileUrl":"\#(url)","imageryMaxZoom":99}"#))?.maxZoom)
        // The source carries it, so the map stretches the last level.
        let limited = try XCTUnwrap(JSONValue.parse(BasemapStyles.onlineRaster(OnlineBasemap(tileUrl: url, styleUrl: nil, attribution: nil, maxZoom: 16))))
        XCTAssertEqual(limited["sources"]?[BasemapStyles.sourceId]?["maxzoom"], .number(16))
        let open = try XCTUnwrap(JSONValue.parse(BasemapStyles.onlineRaster(OnlineBasemap(tileUrl: url, styleUrl: nil, attribution: nil))))
        XCTAssertNil(open["sources"]?[BasemapStyles.sourceId]?["maxzoom"])
    }

    func testDescriptorCacheKeepsDeepestImageryLevel() {
        let d = MapDescriptor(layers: [], basemapItemId: nil, basemap: OnlineBasemap(tileUrl: "https://t", styleUrl: nil, attribution: nil, maxZoom: 16), options: [])
        XCTAssertEqual(MapDescriptors.decode(json(MapDescriptors.encode(d))), d)
    }

    func testDescriptorCacheRoundTrips() {
        let d = MapDescriptor(
            layers: [MapLayerRef(dataLayerId: "d1", layerKey: "a", title: "T", visible: false, look: json(#"{"opacity":0.4}"#))],
            basemapItemId: "bm", basemap: OnlineBasemap(tileUrl: "https://t", styleUrl: nil, attribution: "x"),
            options: [BasemapOption(id: "o", label: "Streets", basemap: OnlineBasemap(tileUrl: nil, styleUrl: "https://s", attribution: nil))])
        XCTAssertEqual(MapDescriptors.decode(json(MapDescriptors.encode(d))), d)
    }

    // MARK: basemap choice

    func testChooseBasemapRules() {
        let pkg = PackageExtent(areaId: "a", areaName: "A", filePath: "/x.pmtiles", bbox: [0, 0, 1, 1], minZoom: 5, maxZoom: 14)
        let web = OnlineBasemap(tileUrl: "https://t", styleUrl: nil, attribution: nil)
        let picked = OnlineBasemap(tileUrl: nil, styleUrl: "https://picked", attribution: nil)
        let inside = LatLon(lat: 0.5, lon: 0.5), outside = LatLon(lat: 5, lon: 5)
        XCTAssertEqual(chooseBasemap(online: true, packages: [pkg], center: inside, onlineBasemap: web, picked: picked), .online(picked), "a picked basemap wins while online")
        XCTAssertEqual(chooseBasemap(online: false, packages: [pkg], center: inside, onlineBasemap: web, picked: picked), .offline(pkg), "offline it cannot load")
        XCTAssertEqual(chooseBasemap(online: true, packages: [pkg], center: inside, onlineBasemap: web), .offline(pkg), "a package covering the view wins even online")
        XCTAssertEqual(chooseBasemap(online: true, packages: [pkg], center: outside, onlineBasemap: web), .online(web))
        XCTAssertEqual(chooseBasemap(online: false, packages: [pkg], center: outside, onlineBasemap: web), .noBasemapHere)
        XCTAssertEqual(chooseBasemap(online: true, packages: [], center: nil, onlineBasemap: OnlineBasemap(tileUrl: " ".isEmpty ? "x" : nil, styleUrl: nil, attribution: nil)), .noBasemapHere, "an unusable basemap is no basemap")
    }

    // MARK: styles and bounds

    func testOfflineStyleReadsTheLocalArchive() throws {
        let pkg = PackageExtent(areaId: "a", areaName: "A", filePath: "/var/mobile/x/a.pmtiles", bbox: [], minZoom: 0, maxZoom: 22)
        let style = try XCTUnwrap(JSONValue.parse(BasemapStyles.offline(pkg)))
        XCTAssertEqual(style["version"]?.intValue, 8)
        XCTAssertEqual(style["sources"]?[BasemapStyles.sourceId]?["url"]?.stringValue, "pmtiles://file:///var/mobile/x/a.pmtiles")
        let ids = (style["layers"]?.arrayValue ?? []).compactMap { $0["id"]?.stringValue }
        XCTAssertTrue(ids.contains("gg-water") && ids.contains("gg-roads-fill") && ids.contains("gg-transportation-fill"))
        XCTAssertNil(style["glyphs"], "no labels offline")
    }

    func testRasterAndBlankStyles() throws {
        let raster = try XCTUnwrap(JSONValue.parse(BasemapStyles.onlineRaster(OnlineBasemap(tileUrl: "https://t/{z}/{x}/{y}.png", styleUrl: nil, attribution: "OSM"))))
        XCTAssertEqual(raster["sources"]?[BasemapStyles.sourceId]?["tiles"]?.arrayValue?.first?.stringValue, "https://t/{z}/{x}/{y}.png")
        XCTAssertEqual(raster["sources"]?[BasemapStyles.sourceId]?["attribution"]?.stringValue, "OSM")
        let blank = try XCTUnwrap(JSONValue.parse(BasemapStyles.blank()))
        XCTAssertEqual(blank["layers"]?.arrayValue?.count, 1)
        XCTAssertEqual(blank["sources"]?.objectValue?.count, 0)
    }

    func testGeoBoundsAndFeatureCollection() throws {
        let features = ["""
            {"geometry":{"type":"Point","coordinates":[-117.2,32.7]}}
            """, """
            {"geometry":{"type":"Polygon","coordinates":[[[-116,33],[-115.5,34],[-116,33]]]}}
            """, #"{"geometry":null}"#].compactMap(JSONValue.parse)
        XCTAssertEqual(GeoBounds.ofFeatures(features), [-117.2, 32.7, -115.5, 34])
        XCTAssertNil(GeoBounds.ofFeatures([]))
        XCTAssertEqual(MapRepository.featureCollection(["{\"a\":1}", "{\"b\":2}"]), #"{"type":"FeatureCollection","features":[{"a":1},{"b":2}]}"#)
        XCTAssertEqual(MapRepository.featureCollection([]), #"{"type":"FeatureCollection","features":[]}"#)
    }

    // MARK: repository

    private final class StubPortal: DownloadAPI {
        var items: [String: ItemSummary] = [:]
        func getItem(id: String) async throws -> ItemSummary {
            guard let i = items[id] else { throw PortalError.notFound(message: id) }
            return i
        }
        func getLayerGeoJson(dataLayerId: String, layerKey: String, bbox: Box?, limit: Int?, cursor: String?, at: String?, dataCollectionId: String?) async throws -> Data { Data() }
        func layerHeadVersion(dataLayerId: String, layerKey: String) async throws -> LayerHead { LayerHead(syncVersion: 0) }
        func layerDelta(dataLayerId: String, layerKey: String, since: Int64, limit: Int?, after: String?, bbox: Box?) async throws -> LayerDeltaResponse { LayerDeltaResponse(syncVersion: 0) }
        func listOfflineAreas(collectionId: String) async throws -> OfflineAreasResponse { OfflineAreasResponse(areas: []) }
        func downloadOfflinePackage(collectionId: String, packageId: String, to destination: URL, onProgress: @escaping (Int64, Int64?) -> Void) async throws {}
    }

    private func item(_ id: String, _ type: String, _ data: String) -> ItemSummary {
        try! JSONDecoder().decode(ItemSummary.self, from: Data(#"{"id":"\#(id)","title":"T","type":"\#(type)","data":\#(data)}"#.utf8))
    }

    func testRepositoryLoadsADownloadedCollectionAndFallsBackToTheCacheOffline() async throws {
        let db = try FieldDatabase()
        let scope = AccountScope(userId: "u1", portal: "https://p/api")
        let support = FileManager.default.temporaryDirectory.appendingPathComponent("gg-map-" + UUID().uuidString, isDirectory: true)
        let cache = support.appendingPathComponent("cache", isDirectory: true)
        try FileManager.default.createDirectory(at: support.appendingPathComponent("packages/c1"), withIntermediateDirectories: true)
        try Data("x".utf8).write(to: support.appendingPathComponent("packages/c1/a1.pmtiles"))

        try await db.upsert(CollectionRecord(id: "c1", title: "Hydrants", mapId: "m1",
                                             dataJson: #"{"mapId":"m1","offlineAreas":[{"id":"a1","bbox":[-118,32,-116,34],"minZoom":6,"maxZoom":15}]}"#,
                                             downloadedAt: "2026-12-05T00:00:00Z", ownerUserId: "u1", portal: scope.portal))
        try await db.replaceLayers(collectionId: "c1", with: [
            LayerRecord(collectionId: "c1", dataLayerId: "dl1", layerKey: "pts", label: "Points", geometryType: "Point", fieldsJson: "[]",
                        schemaHash: "h", editingPolicy: "all-rows", addable: true, boundFormItemId: nil),
            LayerRecord(collectionId: "c1", dataLayerId: "dl2", layerKey: "tbl", label: "Table", geometryType: nil, fieldsJson: "[]",
                        schemaHash: "h", editingPolicy: "all-rows", addable: true, boundFormItemId: nil),
        ])
        try await db.insertFeatures([FeatureRecord(collectionId: "c1", dataLayerId: "dl1", layerKey: "pts", globalId: "g1",
                                                   featureJson: #"{"type":"Feature","geometry":{"type":"Point","coordinates":[-117,33]},"properties":{}}"#, cachedAt: "t")])
        try await db.upsert(OfflinePackageRecord(collectionId: "c1", areaId: "a1", packageId: "p1", areaName: "North", filePath: "packages/c1/a1.pmtiles", sizeBytes: 1, downloadedAt: "t"))
        try await db.upsert(OfflinePackageRecord(collectionId: "c1", areaId: "a2", packageId: "p2", areaName: "Missing file", filePath: "packages/c1/a2.pmtiles", sizeBytes: 1, downloadedAt: "t"))

        let portal = StubPortal()
        portal.items["m1"] = item("m1", "map", #"{"basemap":"bm1","layers":[{"title":"Hydrants","source":{"kind":"data-layer","itemId":"dl1","layerKey":"pts"}}]}"#)
        portal.items["bm1"] = item("bm1", "basemap", #"{"kind":"tile-url","tileUrl":"https://t/{z}/{x}/{y}.png"}"#)
        var online: DownloadAPI? = portal
        let repo = MapRepository(db: db, supportDir: support, cacheDir: cache, scope: { scope }, portal: { online })

        let firstLoad = await repo.load(collectionId: "c1")
        let first = try XCTUnwrap(firstLoad)
        XCTAssertEqual(first.layers.map(\.title), ["Hydrants"], "the table is not drawn")
        XCTAssertEqual(first.onlineBasemap?.tileUrl, "https://t/{z}/{x}/{y}.png")
        XCTAssertEqual(first.packages.map(\.areaId), ["a1"], "a package whose file is gone is left out")
        XCTAssertEqual(first.packages[0].bbox, [-118, 32, -116, 34])
        XCTAssertEqual(first.packages[0].filePath, support.appendingPathComponent("packages/c1/a1.pmtiles").path)
        XCTAssertEqual(first.bounds, [-117, 33, -117, 33])
        let text = try XCTUnwrap(first.geoJson["dl1/pts"])
        XCTAssertTrue(text.hasPrefix(#"{"type":"FeatureCollection""#))
        XCTAssertTrue(text.contains(#""coordinates":[-117,33]"#), "the stored feature text is passed through as is")

        online = nil // the signal drops: the cached map item and basemap stand
        let secondLoad = await repo.load(collectionId: "c1")
        let second = try XCTUnwrap(secondLoad)
        XCTAssertEqual(second.layers.map(\.title), ["Hydrants"])
        XCTAssertEqual(second.onlineBasemap?.tileUrl, "https://t/{z}/{x}/{y}.png")

        let other = MapRepository(db: db, supportDir: support, cacheDir: cache, scope: { AccountScope(userId: "u2", portal: scope.portal) }, portal: { nil })
        let none = await other.load(collectionId: "c1")
        XCTAssertNil(none, "another account's copy is not shown while offline")

        // With the portal reachable the same copy opens live for the other account: tiles, none of the stored features.
        let live = MapRepository(db: db, supportDir: support, cacheDir: cache, scope: { AccountScope(userId: "u2", portal: scope.portal) },
                                 portal: { nil }, apiBase: { "https://p/api" })
        let liveLoad = await live.load(collectionId: "c1")
        let shown = try XCTUnwrap(liveLoad)
        XCTAssertTrue(shown.onlineOnly)
        XCTAssertFalse(shown.downloaded, "not this account's copy")
        XCTAssertFalse((shown.geoJson["dl1/pts"] ?? "").contains("-117"), "the other account's stored features are not drawn")
    }
}
