// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class LiveMapTests: XCTestCase {
    func testTheTileUrlEncodesIdsAndKeepsThePlaceholders() {
        XCTAssertEqual(MapRepository.tileUrl(apiBase: "https://p.example/api/", dataLayerId: "dl 1", layerKey: "a/b"),
                       "https://p.example/api/items/dl%201/layers/a%2Fb/tile/{z}/{x}/{y}.mvt")
    }

    func testSublayerBoundsAndUnion() {
        let data = JSONValue.parse(#"{"layers":[{"id":"a","bbox":[-118,33,-117,34]},{"id":"b","bbox":[1,2]},{"id":"c","bbox":[-120,30,-119,35]}]}"#)
        XCTAssertEqual(MapRepository.sublayerBounds(data, layerKey: "a"), [-118, 33, -117, 34])
        XCTAssertNil(MapRepository.sublayerBounds(data, layerKey: "b"), "a malformed box is not a box")
        XCTAssertNil(MapRepository.sublayerBounds(data, layerKey: "none"))
        XCTAssertEqual(MapRepository.union([[-118, 33, -117, 34], [-120, 30, -119, 35]]), [-120, 30, -117, 35])
        XCTAssertNil(MapRepository.union([]))
    }

    func testACardOpensTheMapWhenDownloadedOrThePortalIsReachableAndHasAMap() {
        func card(downloaded: Bool, data: String?) -> CollectionSummary {
            CollectionSummary(id: "c", title: "T", description: nil, downloaded: downloaded, dataJson: data)
        }
        XCTAssertTrue(card(downloaded: true, data: #"{"mapId":"m"}"#).opensMap(portalReachable: false))
        XCTAssertTrue(card(downloaded: false, data: #"{"mapId":"m"}"#).opensMap(portalReachable: true))
        XCTAssertFalse(card(downloaded: false, data: #"{"mapId":"m"}"#).opensMap(portalReachable: false))
        XCTAssertFalse(card(downloaded: false, data: #"{"formBindings":{}}"#).opensMap(portalReachable: true), "a mapless collection has no map")
        XCTAssertTrue(card(downloaded: false, data: nil).opensMap(portalReachable: true))
    }

    func testTheQueuedOverlayHasItsOwnIdsAndKeepsTheLook() {
        let spec = MapLayerSpec(dataLayerId: "dl", layerKey: "pts", title: "P", kind: .point, visible: true, color: "#3b7a57", look: nil)
        let pending = MapLayerInstaller.pendingSpec(spec)
        XCTAssertNotEqual(pending.sourceId, spec.sourceId)
        XCTAssertNotEqual(pending.circleId, spec.circleId)
        XCTAssertEqual(pending.color, spec.color)
        XCTAssertEqual(pending.kind, spec.kind)
    }
}
