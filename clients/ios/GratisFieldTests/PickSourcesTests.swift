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
}
