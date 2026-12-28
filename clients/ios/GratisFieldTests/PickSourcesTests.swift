// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class PickSourcesTests: XCTestCase {
    func testWantedFindsEachPickQuestionAtAnyDepthOnce() throws {
        let json = #"[{"type":"text"},{"type":"pick-feature","sourceItemId":"a","sourceLayerKey":"parcels"},{"type":"group","children":[{"type":"pick-feature","sourceItemId":"b"},{"type":"pick-feature","sourceItemId":"a","sourceLayerKey":"parcels"}]},{"type":"pick-feature","sourceItemId":""}]"#
        let q = try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8))
        XCTAssertEqual(PickSources.wanted(q), [PickSources.Wanted(dataLayerId: "a", layerKey: "parcels"), PickSources.Wanted(dataLayerId: "b", layerKey: nil)])
    }

    func testSourcesRoundTripAndBecomeLayersWithTheirCursor() {
        let s = PickSources.Source(dataLayerId: "a", layerKey: "parcels", label: "Parcels", fieldsJson: #"[{"name":"name"}]"#, syncVersion: 42, featureCount: 7)
        let row = PickSources.record(collectionId: "c1", sources: [s], now: "2026-12-28T00:00:00Z")
        XCTAssertEqual(PickSources.decode(row), [s])
        let layer = s.asLayer(collectionId: "c1")
        XCTAssertEqual(layer.syncVersion, 42)
        XCTAssertFalse(layer.addable)
        XCTAssertNil(layer.boundFormItemId)
    }

    func testTheSourceRowGoesWithTheCollection() async throws {
        let db = try FieldDatabase()
        try await db.upsert(CollectionRecord(id: "c1", title: "T", mapId: "", dataJson: "{}", downloadedAt: nil, ownerUserId: "u", portal: "p"))
        try await db.upsert(PickSources.record(collectionId: "c1", sources: [], now: "2026-12-28T00:00:00Z"))
        try await db.deleteCollection(id: "c1")
        let row = try await db.form(id: PickSources.key("c1"))
        XCTAssertNil(row)
    }

    // What a phone does with a layer it keeps for a pick question when the person's access changes: rows read under access
    // they no longer have must not stay.

    func testUnsharedOrDeletedMeansTheRowsGo() {
        XCTAssertTrue(DownloadRules.noLongerReadable(PortalError.auth(status: 403, message: "forbidden", code: nil)))
        XCTAssertTrue(DownloadRules.noLongerReadable(PortalError.notFound(message: "gone")))
    }

    func testAnExpiredSignInOrAFailureToReachTheServerKeepsTheCopy() {
        XCTAssertFalse(DownloadRules.noLongerReadable(PortalError.auth(status: 401, message: "expired", code: nil)))
        XCTAssertFalse(DownloadRules.noLongerReadable(PortalError.auth(status: 403, message: "read only", code: "org_read_only")))
        XCTAssertFalse(DownloadRules.noLongerReadable(URLError(.notConnectedToInternet)))
        XCTAssertFalse(DownloadRules.noLongerReadable(PortalError.server(status: 500, message: "oops")))
    }

    func testFewerRowsOrANarrowerAreaIsAChangedFingerprintAndTheLayerIsReadWhole() {
        // Own rows only, a tighter area, a hidden field or a narrowed share all change what the server hashes.
        XCTAssertTrue(DownloadRules.accessChanged(storedFingerprint: "a1b2", serverFingerprint: "c3d4"))
        XCTAssertFalse(DownloadRules.accessChanged(storedFingerprint: "a1b2", serverFingerprint: "a1b2"))
    }

    func testAServerThatSendsNoFingerprintCannotSayAndTheLayerIsReadWhole() {
        XCTAssertTrue(DownloadRules.accessChanged(storedFingerprint: "a1b2", serverFingerprint: nil))
        XCTAssertTrue(DownloadRules.accessChanged(storedFingerprint: nil, serverFingerprint: nil))
    }

    func testTheCollectionsFeatureCountLeavesOutTheRowsKeptForPickQuestions() async throws {
        let db = try FieldDatabase()
        try await db.upsert(LayerRecord(collectionId: "c1", dataLayerId: "own", layerKey: "points", label: "Points", geometryType: "Point", fieldsJson: "[]",
                                        schemaHash: "h", editingPolicy: "all-rows", addable: true, boundFormItemId: nil, syncVersion: nil, syncBboxJson: nil,
                                        syncClipFingerprint: nil, attachmentsEnabled: true))
        func row(_ layer: String, _ id: String) -> FeatureRecord {
            FeatureRecord(collectionId: "c1", dataLayerId: layer, layerKey: "points", globalId: id, featureJson: "{}", cachedAt: "2026-12-28T00:00:00Z")
        }
        try await db.insertFeatures([row("own", "a"), row("own", "b"), row("other", "x"), row("other", "y"), row("other", "z")])
        let own = try await db.ownFeatureCount(collectionId: "c1")
        let all = try await db.featureCount(collectionId: "c1")
        XCTAssertEqual(own, 2)
        XCTAssertEqual(all, 5)
    }

    func testABigLayerChoiceIsRememberedPerCollectionAndGoesWithIt() async throws {
        let db = try FieldDatabase()
        try await db.upsert(CollectionRecord(id: "c1", title: "T", mapId: "", dataJson: "{}", downloadedAt: nil, ownerUserId: "u", portal: "p"))
        var c = PickSources.Choices()
        c.allowed = [PickSources.layerId("a", "parcels")]
        c.skipped = [PickSources.Skipped(dataLayerId: "b", layerKey: "roads", label: "Roads", featureCount: 90_000)]
        try await PickSources.saveChoices(db: db, collectionId: "c1", choices: c, now: "2026-12-28T00:00:00Z")
        let back = await PickSources.loadChoices(db: db, collectionId: "c1")
        XCTAssertEqual(back, c)
        let other = await PickSources.loadChoices(db: db, collectionId: "c2")
        XCTAssertEqual(other, PickSources.Choices())
        XCTAssertEqual(PickSources.approxMegabytes(10), 1)
        XCTAssertEqual(PickSources.approxMegabytes(50_000), 97)
        try await db.deleteCollection(id: "c1")
        let gone = await PickSources.loadChoices(db: db, collectionId: "c1")
        XCTAssertEqual(gone, PickSources.Choices())
    }
}
