// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class LiveMapTests: XCTestCase {
    func testTheTileUrlEncodesIdsAndKeepsThePlaceholders() {
        XCTAssertEqual(MapRepository.tileUrl(apiBase: "https://p.example/api/", dataLayerId: "dl 1", layerKey: "a/b"),
                       "https://p.example/api/items/dl%201/layers/a%2Fb/tile/{z}/{x}/{y}.mvt")
    }

    func testATimeoutReturnsAtTheDeadlineEvenWhenTheOperationIgnoresACancel() async {
        let started = Date()
        // A sleep that is not cancellable stands for a request that does not stop when asked to.
        let late: Int? = await MapRepository.withTimeout(0.3) {
            await withCheckedContinuation { (c: CheckedContinuation<Int, Never>) in
                DispatchQueue.global().asyncAfter(deadline: .now() + 3) { c.resume(returning: 1) }
            }
        }
        XCTAssertNil(late)
        XCTAssertLessThan(Date().timeIntervalSince(started), 2, "the wait ended at the deadline, not when the operation did")
        let quick: Int? = await MapRepository.withTimeout(5) { 7 }
        XCTAssertEqual(quick, 7)
        let failed: Int? = await MapRepository.withTimeout(5) { throw CancellationError() }
        XCTAssertNil(failed)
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
        var formFirst = card(downloaded: true, data: #"{"mapId":"m"}"#)
        formFirst.entry = .form
        XCTAssertFalse(formFirst.opensMap(portalReachable: true), "a form-first collection opens its start screen, not the map")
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

final class TileAuthTests: XCTestCase {
    private let base = "https://p.example/api"

    func testOnlyThePortalsApiIsTheirs() {
        XCTAssertTrue(PortalTileAuth.isApiUrl(URL(string: "https://p.example/api/items/x/layers/y/tile/1/2/3.mvt")!, base: base))
        XCTAssertFalse(PortalTileAuth.isApiUrl(URL(string: "https://p.example/api-other/x")!, base: base))
        XCTAssertFalse(PortalTileAuth.isApiUrl(URL(string: "https://tiles.other.example/api/x")!, base: base))
        XCTAssertFalse(PortalTileAuth.isApiUrl(URL(string: "http://p.example/api/x")!, base: base), "another scheme is another place")
        XCTAssertFalse(PortalTileAuth.isApiUrl(URL(string: "https://p.example/api/x")!, base: nil))
    }

    func testARedirectOffTheApiLosesTheTokenAndOneWithinItKeepsIt() {
        var away = URLRequest(url: URL(string: "https://storage.other.example/tile")!)
        away.setValue("Bearer secret", forHTTPHeaderField: "Authorization")
        XCTAssertNil(PortalTileAuth.redirected(away, apiBase: base).value(forHTTPHeaderField: "Authorization"))
        var within = URLRequest(url: URL(string: "https://p.example/api/other")!)
        within.setValue("Bearer secret", forHTTPHeaderField: "Authorization")
        XCTAssertEqual(PortalTileAuth.redirected(within, apiBase: base).value(forHTTPHeaderField: "Authorization"), "Bearer secret")
    }

    func testAFileRedirectToAnotherHostLosesTheSignInToken() {
        let guardian = RedirectTokenGuard(apiBase: "https://portal.example/api")
        let task = URLSession.shared.dataTask(with: URL(string: "https://portal.example/api/x")!)
        let response = HTTPURLResponse(url: URL(string: "https://portal.example/api/x")!, statusCode: 302, httpVersion: nil, headerFields: nil)!
        func follow(_ to: String) -> URLRequest? {
            var next = URLRequest(url: URL(string: to)!)
            next.setValue("Bearer secret", forHTTPHeaderField: "Authorization")
            var out: URLRequest?
            guardian.urlSession(URLSession.shared, task: task, willPerformHTTPRedirection: response, newRequest: next) { out = $0 }
            return out
        }
        XCTAssertNil(follow("https://files.example/bucket/a.jpg")?.value(forHTTPHeaderField: "Authorization"))
        XCTAssertEqual(follow("https://portal.example/api/y")?.value(forHTTPHeaderField: "Authorization"), "Bearer secret")
    }
}
