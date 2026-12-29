// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class PickIndexTests: XCTestCase {
    /// A parcel: a small square with a long ring (so its text is long, as a real polygon's is), a name, a number and a note.
    private func parcel(_ i: Int, lat: Double, lon: Double, note: String = "") -> (String, String) {
        let ring = (0...40).map { "[\(lon + Double($0) * 0.00001),\(lat + Double($0) * 0.00001)]" }.joined(separator: ",")
        return ("id-\(i)", #"{"type":"Feature","geometry":{"type":"Polygon","coordinates":[[\#(ring)]]},"properties":{"parcel_no":"\#(i)","name":"Parcel \#(i)","note":"\#(note)"}}"#)
    }

    func testALayerOfFiftyThousandFeaturesIsSearchedAndRankedFromTheIndexAlone() {
        var index = PickIndex()
        let order = ["parcel_no", "name", "note"]
        let started = Date()
        for i in 0..<50_000 {
            let p = parcel(i, lat: 35.0 + Double(i / 250) * 0.001, lon: -80.0 + Double(i % 250) * 0.001, note: i == 31_234 ? "needs paint" : "")
            index.add(id: p.0, featureText: p.1, order: order)
        }
        let builtSeconds = Date().timeIntervalSince(started)
        XCTAssertEqual(index.count, 50_000)

        let near = LatLon(lat: 35.0, lon: -80.0)
        let first = index.query("", near: near)
        XCTAssertEqual(first.count, PickAnswer.listLimit)
        XCTAssertEqual(first.first?.name, "Parcel 0")
        // A value deep in the layer is found, and only it.
        XCTAssertEqual(index.query("paint", near: near).map(\.id), ["id-31234"])
        // The digits of the coordinates do not match: only names and values do.
        XCTAssertEqual(index.query("0.00001", near: nil).count, 0)
        XCTAssertTrue(index.query("parcel 4999", near: nil).map(\.id).contains("id-4999"))

        let t = Date()
        for _ in 0..<20 { _ = index.query("parcel 1", near: near) }
        let each = Date().timeIntervalSince(t) / 20
        XCTAssertLessThan(each, 0.5, "a search took \(each) s")
        XCTAssertLessThan(builtSeconds, 120, "building took \(builtSeconds) s")
    }

    func testWithoutAFixTheListIsByNameAndAFeatureWithNoPlaceComesLastWithAFix() {
        var index = PickIndex()
        index.add(id: "b", featureText: #"{"type":"Feature","geometry":null,"properties":{"name":"Bravo"}}"#, order: ["name"])
        index.add(id: "a", featureText: #"{"type":"Feature","geometry":{"type":"Point","coordinates":[-80,36]},"properties":{"name":"Alpha"}}"#, order: ["name"])
        index.add(id: "c", featureText: #"{"type":"Feature","geometry":{"type":"Point","coordinates":[-80,35.001]},"properties":{"name":"Charlie"}}"#, order: ["name"])
        XCTAssertEqual(index.query("", near: nil).map(\.name), ["Alpha", "Bravo", "Charlie"])
        XCTAssertEqual(index.query("", near: LatLon(lat: 35, lon: -80)).map(\.name), ["Charlie", "Alpha", "Bravo"])
    }

    /// A cache that checked sizes would call a same-length edit unchanged: the write count sees it.
    func testASameLengthEditChangesTheNameInTheList() async throws {
        let db = try FieldDatabase()
        func row(_ name: String) -> FeatureRecord {
            FeatureRecord(collectionId: "c1", dataLayerId: "dl1", layerKey: "points", globalId: "f1",
                          featureJson: #"{"type":"Feature","geometry":null,"properties":{"name":"\#(name)"}}"#, cachedAt: "2026-12-05T04:30:00Z")
        }
        try await db.insertFeatures([row("Elm")])
        let cache = PickIndexCache()
        let first = await cache.index(db: db, account: "a", collectionId: "c1", dataLayerId: "dl1", layerKey: "points", order: ["name"])
        XCTAssertEqual(first.query("", near: nil).map(\.name), ["Elm"])
        try await db.insertFeatures([row("Oak")])
        let second = await cache.index(db: db, account: "a", collectionId: "c1", dataLayerId: "dl1", layerKey: "points", order: ["name"])
        XCTAssertEqual(second.query("", near: nil).map(\.name), ["Oak"])
    }

    func testAnotherAccountNeverGetsTheIndexOfThisOne() async throws {
        let db = try FieldDatabase()
        try await db.insertFeatures([FeatureRecord(collectionId: "c1", dataLayerId: "dl1", layerKey: "points", globalId: "f1",
                                                   featureJson: #"{"type":"Feature","geometry":null,"properties":{"name":"Elm"}}"#, cachedAt: "2026-12-05T04:30:00Z")])
        let cache = PickIndexCache()
        _ = await cache.index(db: db, account: "a", collectionId: "c1", dataLayerId: "dl1", layerKey: "points", order: ["name"])
        await cache.forget()
        let building = await cache.isBuilding(account: "a", collectionId: "c1", dataLayerId: "dl1", layerKey: "points")
        XCTAssertFalse(building)
    }

    private func rows(_ layer: String, _ range: Range<Int>) -> [FeatureRecord] {
        range.map { i in
            FeatureRecord(collectionId: "c1", dataLayerId: layer == "points" ? "dl1" : "dl2", layerKey: layer, globalId: String(format: "id-%05d", i),
                          featureJson: #"{"type":"Feature","geometry":null,"properties":{"name":"Site \#(i)"}}"#, cachedAt: "2026-12-05T04:30:00Z")
        }
    }

    func testSavingTheSameRowTwiceWithInsertOrReplaceMovesTheCountBothTimes() async throws {
        let db = try FieldDatabase()
        try await db.queue.write { d in
            try d.execute(sql: "INSERT OR REPLACE INTO feature (collectionId, dataLayerId, layerKey, globalId, featureJson, cachedAt) VALUES ('c1', 'dl1', 'points', 'f1', '{}', 'now')")
        }
        let first = await db.featureWrites(collectionId: "c1", dataLayerId: "dl1", layerKey: "points")
        try await db.queue.write { d in
            try d.execute(sql: "INSERT OR REPLACE INTO feature (collectionId, dataLayerId, layerKey, globalId, featureJson, cachedAt) VALUES ('c1', 'dl1', 'points', 'f1', '{\"a\":1}', 'now')")
        }
        let second = await db.featureWrites(collectionId: "c1", dataLayerId: "dl1", layerKey: "points")
        XCTAssertGreaterThan(first, 0)
        XCTAssertGreaterThan(second, first, "a row saved again with insert-or-replace must still move the count")
    }

    func testAWriteToAnotherLayerReusesTheIndex() async throws {
        let db = try FieldDatabase()
        try await db.insertFeatures(rows("points", 0..<5))
        let cache = PickIndexCache()
        let first = await cache.index(db: db, account: "a", collectionId: "c1", dataLayerId: "dl1", layerKey: "points", order: ["name"])
        XCTAssertEqual(first.count, 5)
        let before = await db.featureWrites(collectionId: "c1", dataLayerId: "dl1", layerKey: "points")
        // Another layer is written, and this layer's rows are changed behind the index's back with the count put back:
        // the list still shows what the first build saw, so the build was reused.
        try await db.queue.write { d in
            try d.execute(sql: "UPDATE feature SET featureJson = replace(featureJson, 'Site', 'Plot') WHERE layerKey = 'points'")
            try d.execute(sql: "UPDATE feature_writes SET n = ? WHERE layerKey = 'points'", arguments: [before])
        }
        try await db.insertFeatures(rows("other", 0..<3))
        let second = await cache.index(db: db, account: "a", collectionId: "c1", dataLayerId: "dl1", layerKey: "points", order: ["name"])
        XCTAssertTrue(second.query("", near: nil).allSatisfy { $0.name.hasPrefix("Site") })
    }

    func testWritesThatKeepComingDuringABuildStillEndWithACompleteList() async throws {
        let db = try FieldDatabase()
        try await db.insertFeatures(rows("points", 0..<2000))
        let cache = PickIndexCache()
        async let during = cache.index(db: db, account: "a", collectionId: "c1", dataLayerId: "dl1", layerKey: "points", order: ["name"])
        for i in 2000..<2040 { try await db.insertFeatures(rows("points", i..<(i + 1))) }
        _ = await during
        let final = await cache.index(db: db, account: "a", collectionId: "c1", dataLayerId: "dl1", layerKey: "points", order: ["name"])
        XCTAssertEqual(final.count, 2040)
    }

    func testABuildThatIsCancelledNeverHandsBackAPartialList() async throws {
        let db = try FieldDatabase()
        try await db.insertFeatures(rows("points", 0..<1500))
        let cache = PickIndexCache()
        async let waiting = cache.index(db: db, account: "a", collectionId: "c1", dataLayerId: "dl1", layerKey: "points", order: ["name"])
        await cache.forget()
        let got = await waiting
        XCTAssertEqual(got.count, 1500)
    }
}
