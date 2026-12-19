// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class OfflineAreasTests: XCTestCase {
    private func area(_ id: String, _ name: String) -> OfflineArea {
        OfflineArea(id: id, name: name, bbox: [0, 0, 1, 1], minZoom: 8, maxZoom: 14, refreshDays: nil)
    }

    private func summary(_ id: String, status: String = "ready", size: Int64? = 100, error: String? = nil) -> OfflinePackageSummary {
        OfflinePackageSummary(id: id, areaId: "x", status: status, bbox: nil, minZoom: nil, maxZoom: nil, tileCount: nil,
                              sizeBytes: size, error: error, createdAt: nil)
    }

    private func stored(_ areaId: String, package: String, name: String = "Stored") -> OfflinePackageRecord {
        OfflinePackageRecord(collectionId: "c1", areaId: areaId, packageId: package, areaName: name,
                             filePath: "packages/c1/\(areaId).pmtiles", sizeBytes: 50, downloadedAt: "2026-12-05T00:00:00Z")
    }

    func testEveryStateFollowsTheDeviceAndThePortal() {
        let server: [OfflineAreaWithPackage] = [
            OfflineAreaWithPackage(area: area("ready", "B ready"), current: summary("p1"), pending: nil, lastFailure: nil),
            OfflineAreaWithPackage(area: area("newer", "A newer"), current: summary("p9"), pending: nil, lastFailure: nil),
            OfflineAreaWithPackage(area: area("fresh", "C fresh"), current: summary("p3", size: 7), pending: nil, lastFailure: nil),
            OfflineAreaWithPackage(area: area("busy", "D busy"), current: nil, pending: summary("p4", status: "building"), lastFailure: nil),
            OfflineAreaWithPackage(area: area("bad", "E bad"), current: nil, pending: nil, lastFailure: summary("p5", status: "failed", error: "no tiles")),
        ]
        let local = [stored("ready", package: "p1"), stored("newer", package: "p2"), stored("gone", package: "p6", name: "F gone")]
        let rows = OfflineAreasModel.rows(server: server, stored: local) { _ in true }
        XCTAssertEqual(rows.map { $0.name }, ["A newer", "B ready", "C fresh", "D busy", "E bad", "F gone"])
        XCTAssertEqual(rows.map { $0.state }, [.updateAvailable, .ready, .notDownloaded, .preparing, .failed, .onDeviceOnly])
        XCTAssertEqual(rows[2].sizeBytes, 7, "a download that is not on the device shows the portal's size")
        XCTAssertEqual(rows[4].failure, "no tiles")
        XCTAssertTrue(rows[0].canUpdate && rows[0].canDelete && !rows[0].canDownload)
        XCTAssertTrue(rows[2].canDownload && !rows[2].canDelete)
    }

    func testAMissingFileCountsAsNotOnTheDevice() {
        let server = [OfflineAreaWithPackage(area: area("a", "A"), current: summary("p1"), pending: nil, lastFailure: nil)]
        let rows = OfflineAreasModel.rows(server: server, stored: [stored("a", package: "p1")]) { _ in false }
        XCTAssertEqual(rows.map { $0.state }, [.notDownloaded])
    }

    func testWithoutThePortalTheDeviceListIsShownAsReady() {
        let rows = OfflineAreasModel.rows(server: nil, stored: [stored("b", package: "p", name: "b"), stored("a", package: "p", name: "A")]) { _ in true }
        XCTAssertEqual(rows.map { $0.name }, ["A", "b"])
        XCTAssertEqual(rows.map { $0.state }, [.ready, .ready])
    }

    func testPercent() {
        XCTAssertNil(OfflineAreasModel.percent(received: 5, total: nil))
        XCTAssertNil(OfflineAreasModel.percent(received: 5, total: 0))
        XCTAssertEqual(OfflineAreasModel.percent(received: 50, total: 200), 25)
        XCTAssertEqual(OfflineAreasModel.percent(received: 900, total: 200), 100)
        XCTAssertEqual(OfflineAreasModel.percent(received: -4, total: 200), 0)
    }

    func testStorageSumsPerCollectionAndKeepsOtherAccountsAnonymous() {
        func rec(_ id: String, _ title: String) -> CollectionRecord {
            CollectionRecord(id: id, title: title, mapId: "m", dataJson: "{}", downloadedAt: nil, ownerUserId: "u1", portal: "p")
        }
        let report = StorageModel.build(
            owned: [rec("a", "Alpha"), rec("b", "Beta")],
            packages: [CollectionBytes(collectionId: "a", bytes: 100), CollectionBytes(collectionId: "zz", bytes: 30)],
            features: [CollectionBytes(collectionId: "b", bytes: 500), CollectionBytes(collectionId: "a", bytes: 10)],
            schema: [CollectionBytes(collectionId: "a", bytes: 5), CollectionBytes(collectionId: "zz", bytes: 20)])
        XCTAssertEqual(report.collections.map { $0.title }, ["Beta", "Alpha"], "largest first")
        XCTAssertEqual(report.collections[1].totalBytes, 115)
        XCTAssertEqual(report.otherBytes, 50)
        XCTAssertEqual(report.totalBytes, 665)
        XCTAssertEqual(report.barShares.reduce(0, +), 1.0, accuracy: 0.0001)
        XCTAssertEqual(StorageModel.build(owned: [], packages: [], features: [], schema: []).barShares, [0, 0, 0, 0])
    }

    func testSharedMapCountsOnceOnTheDevice() {
        func rec(_ id: String) -> CollectionRecord {
            CollectionRecord(id: id, title: id, mapId: "m", dataJson: "{}", downloadedAt: nil, ownerUserId: "u1", portal: "p")
        }
        let report = StorageModel.build(owned: [rec("a"), rec("b")], packages: [], features: [], schema: [], packageFiles: [
            PackageFile(collectionId: "a", path: "one", bytes: 1000), PackageFile(collectionId: "b", path: "one", bytes: 1000),
            PackageFile(collectionId: "b", path: "two", bytes: 50)])
        XCTAssertEqual(report.collections.first { $0.collectionId == "a" }?.mapsBytes, 1000)
        XCTAssertEqual(report.collections.first { $0.collectionId == "b" }?.mapsBytes, 1050)
        XCTAssertEqual(report.collections.first { $0.collectionId == "b" }?.sharedMapsBytes, 1000)
        XCTAssertEqual(report.mapsBytes, 1050)
        XCTAssertEqual(report.totalBytes, 1050)
        XCTAssertEqual(report.sharedMapsBytes, 1000)
        XCTAssertEqual(report.sharedMaps, [SharedMap(path: "one", bytes: 1000, collectionTitles: ["a", "b"])])
    }

    func testAnotherAccountsSharedMapDoesNotChangeThisAccountsTotals() {
        let mine = CollectionRecord(id: "a", title: "Alpha", mapId: "m", dataJson: "{}", downloadedAt: nil, ownerUserId: "u1", portal: "p")
        let report = StorageModel.build(owned: [mine], packages: [], features: [], schema: [], packageFiles: [
            PackageFile(collectionId: "a", path: "mine", bytes: 100),
            PackageFile(collectionId: "x", path: "theirs", bytes: 5000), PackageFile(collectionId: "y", path: "theirs", bytes: 5000)])
        XCTAssertEqual(report.mapsBytes, 100)
        XCTAssertEqual(report.sharedMapsBytes, 0)
        XCTAssertEqual(report.otherBytes, 5000)
        XCTAssertEqual(report.totalBytes, 5100)
    }

    func testSharedPackageRules() {
        let have = PackageCoverage(bbox: [-80, 35, -79, 36], minZoom: 0, maxZoom: 16)
        XCTAssertTrue(SharedPackages.covers(have, bbox: [-79.9, 35.1, -79.1, 35.9], minZoom: 0, maxZoom: 15))
        XCTAssertFalse(SharedPackages.covers(have, bbox: [-80.1, 35.1, -79.1, 35.9], minZoom: 0, maxZoom: 15))
        XCTAssertFalse(SharedPackages.covers(have, bbox: [-79.9, 35.1, -79.1, 35.9], minZoom: 0, maxZoom: 17))
        let now = ISO8601DateFormatter().date(from: "2026-12-19T00:00:00Z")!
        XCTAssertTrue(SharedPackages.isFresh("2026-09-21T00:00:00Z", now: now))
        XCTAssertFalse(SharedPackages.isFresh("2026-09-19T00:00:00Z", now: now))
        XCTAssertTrue(SharedPackages.sameBasemap("a", "b"))
        XCTAssertFalse(SharedPackages.sameBasemap("a", "b@@usgs"))
        XCTAssertFalse(SharedPackages.sameBasemap("a@@x", "a@@y"))
    }

    func testByteFormatting() {
        let us = Locale(identifier: "en_US")
        XCTAssertEqual(StorageModel.formatBytes(12, locale: us), "12 B")
        XCTAssertEqual(StorageModel.formatBytes(312 * 1024, locale: us), "312 KB")
        XCTAssertEqual(StorageModel.formatBytes(Int64(1.5 * 1024 * 1024), locale: us), "1.5 MB")
        XCTAssertEqual(StorageModel.formatBytes(-5, locale: us), "0 B")
    }

    func testDatabaseStorageSumsAndPackageDelete() async throws {
        let db = try FieldDatabase()
        try await db.upsert(CollectionRecord(id: "c1", title: "One", mapId: "m", dataJson: "{}", downloadedAt: nil, ownerUserId: "u1", portal: "p"))
        try await db.upsert(stored("a1", package: "p1"))
        try await db.upsert(FeatureRecord(collectionId: "c1", dataLayerId: "dl", layerKey: "k", globalId: "g1", featureJson: "{\"a\":1}", cachedAt: "t"))
        let packages = try await db.packageBytes()
        let features = try await db.featureBytes()
        let schema = try await db.schemaBytes()
        XCTAssertEqual(packages, [CollectionBytes(collectionId: "c1", bytes: 50)])
        XCTAssertEqual(features, [CollectionBytes(collectionId: "c1", bytes: 7)])
        XCTAssertEqual(schema, [CollectionBytes(collectionId: "c1", bytes: 2)])
        try await db.deletePackage(collectionId: "c1", areaId: "a1")
        let after = try await db.packages(collectionId: "c1")
        XCTAssertTrue(after.isEmpty)
    }
}

final class CollectionLocksTests: XCTestCase {
    private actor Log {
        var events: [String] = []
        func add(_ e: String) { events.append(e) }
    }

    func testRunsOnePerCollectionInOrderAndLetsOthersThrough() async throws {
        let locks = CollectionLocks()
        let log = Log()
        async let first: Void = locks.withLock("c1") {
            await log.add("a start")
            try await Task.sleep(nanoseconds: 150_000_000)
            await log.add("a end")
        }
        try await Task.sleep(nanoseconds: 30_000_000)
        async let second: Void = locks.withLock("c1") {
            await log.add("b start")
            await log.add("b end")
        }
        try await Task.sleep(nanoseconds: 30_000_000)
        try await locks.withLock("c2") { await log.add("other collection") }
        _ = try await (first, second)
        let events = await log.events
        XCTAssertEqual(events, ["a start", "other collection", "a end", "b start", "b end"])
    }

    func testAThrowingRunReleasesTheLock() async throws {
        struct Boom: Error {}
        let locks = CollectionLocks()
        do { try await locks.withLock("c1") { throw Boom() } } catch {}
        var ran = false
        try await locks.withLock("c1") { ran = true }
        XCTAssertTrue(ran)
    }

    // MARK: imagery packages

    func testPackageKeysRoundTrip() {
        XCTAssertEqual(OfflinePackageKeys.key(areaId: "a1", basemapId: nil), "a1")
        XCTAssertEqual(OfflinePackageKeys.areaOf("a1"), "a1")
        XCTAssertNil(OfflinePackageKeys.basemapOf("a1"))
        let key = OfflinePackageKeys.key(areaId: "a1", basemapId: "sat")
        XCTAssertEqual(OfflinePackageKeys.areaOf(key), "a1")
        XCTAssertEqual(OfflinePackageKeys.basemapOf(key), "sat")
    }

    func testExtrasBecomeRowsOfTheirOwn() {
        func summary(_ id: String, _ status: String, _ basemapId: String?) -> OfflinePackageSummary {
            OfflinePackageSummary(id: id, areaId: "a1", basemapId: basemapId, basemapName: basemapId == nil ? nil : "Satellite",
                                  kind: basemapId == nil ? "vector" : "raster", status: status)
        }
        let area = OfflineArea(id: "a1", name: "North", bbox: [0, 0, 1, 1], minZoom: 0, maxZoom: 14)
        let entry = OfflineAreaWithPackage(area: area, current: summary("p1", "ready", nil), pending: nil, lastFailure: nil,
                                           extras: [summary("p2", "ready", "sat"), summary("p3", "building", "topo")])
        let rows = [entry].withExtras(fallbackName: "Imagery")
        XCTAssertEqual(rows.map { $0.area.id }, ["a1", "a1@@sat", "a1@@topo"])
        XCTAssertEqual(rows[1].area.name, "North · Satellite")
        XCTAssertEqual(rows[1].current?.id, "p2")
        XCTAssertEqual(rows[2].pending?.id, "p3")
        XCTAssertNil(rows[2].current)
    }

    func testStreetsWinOverImageryUntilImageryIsPicked() {
        let box = [-81.65, 38.34, -81.61, 38.38]
        let streets = PackageExtent(areaId: "a1", areaName: "A", filePath: "/s.pmtiles", bbox: box, minZoom: 0, maxZoom: 14)
        let imagery = PackageExtent(areaId: "a1@@sat", areaName: "A · Satellite", filePath: "/i.pmtiles", bbox: box, minZoom: 0, maxZoom: 14,
                                    basemapId: "sat", basemapName: "Satellite")
        let inside = LatLon(lat: 38.36, lon: -81.63)
        XCTAssertEqual(chooseBasemap(online: false, packages: [imagery, streets], center: inside, onlineBasemap: nil), .offline(streets))
        XCTAssertEqual(chooseBasemap(online: false, packages: [streets, imagery], center: inside, onlineBasemap: nil,
                                     offlinePickedBasemapId: "sat"), .offline(imagery))
        XCTAssertEqual(offlineBasemapsAt([imagery, streets], center: inside), [streets, imagery])
        XCTAssertEqual(offlineBasemapsAt([imagery, streets], center: LatLon(lat: 40, lon: -75)), [])
    }

    private func pmtilesHeader(west: Int32, south: Int32, east: Int32, north: Int32, minZoom: UInt8 = 0, maxZoom: UInt8 = 14) -> Data {
        var bytes = [UInt8](repeating: 0, count: 127)
        bytes.replaceSubrange(0..<7, with: Array("PMTiles".utf8))
        bytes[7] = 3
        bytes[100] = minZoom
        bytes[101] = maxZoom
        for (at, v) in [(102, west), (106, south), (110, east), (114, north)] {
            let u = UInt32(bitPattern: v)
            for i in 0..<4 { bytes[at + i] = UInt8((u >> (8 * UInt32(i))) & 0xff) }
        }
        return Data(bytes)
    }

    func testPMTilesHeaderStatesItsBoxAndZoomRange() {
        let header = PMTilesHeader.parse(pmtilesHeader(west: -816_500_000, south: 383_400_000, east: -816_100_000, north: 383_800_000, maxZoom: 16))
        XCTAssertEqual(header?.bbox, [-81.65, 38.34, -81.61, 38.38])
        XCTAssertEqual(header?.minZoom, 0)
        XCTAssertEqual(header?.maxZoom, 16)
    }

    func testPMTilesHeaderWithNoBoundsOrWrongMagicIsRefused() {
        XCTAssertNil(PMTilesHeader.parse(pmtilesHeader(west: 0, south: 0, east: 0, north: 0)))
        XCTAssertNil(PMTilesHeader.parse(Data(repeating: 0, count: 127)))
        XCTAssertNil(PMTilesHeader.parse(Data("PMTiles".utf8)))
    }
}
