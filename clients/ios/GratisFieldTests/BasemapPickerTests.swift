// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class BasemapPickerTests: XCTestCase {
    private func item(_ id: String, _ title: String, _ data: String) -> ItemSummary {
        ItemSummary(id: id, title: title, type: "basemap", description: nil, updatedAt: nil, ownerId: nil, data: JSONValue.parse(data))
    }

    func testTheLibraryListsOnlyBasemapsTheAppCanDraw() {
        let items = [
            item("b1", "Streets", #"{"kind":"tile-url","tileUrl":"https://t/{z}/{x}/{y}.png"}"#),
            item("b2", "  ", #"{"kind":"tile-url","tileUrl":"https://t/{z}/{x}/{y}.png"}"#),
            item("b3", "Archive", #"{"kind":"tile-url","tileUrl":"pmtiles://x"}"#),
            item("b4", "Vector", #"{"kind":"style-url","styleUrl":"https://s/style.json"}"#),
            item("b5", "No data", "null"),
        ]
        let options = MapDescriptors.basemapOptions(items: items)
        XCTAssertEqual(options.map { $0.id }, ["b1", "b4"])
        XCTAssertEqual(options.map { $0.label }, ["Streets", "Vector"])
    }

    func testAPickedBasemapWinsOnlineAndNeverOffline() {
        let own = OnlineBasemap(tileUrl: "https://own/{z}/{x}/{y}.png", styleUrl: nil, attribution: nil)
        let picked = OnlineBasemap(tileUrl: "https://picked/{z}/{x}/{y}.png", styleUrl: nil, attribution: nil)
        XCTAssertEqual(chooseBasemap(online: true, packages: [], center: nil, onlineBasemap: own, picked: picked), .online(picked))
        XCTAssertEqual(chooseBasemap(online: false, packages: [], center: nil, onlineBasemap: own, picked: picked), .noBasemapHere)
    }

    @MainActor
    func testPickingTheMapsOwnClearsThePickAndItIsMarkedCurrentThen() {
        let model = MapViewModel(collectionId: "c1", repository: MapRepository(
            db: try! FieldDatabase(), supportDir: FileManager.default.temporaryDirectory,
            cacheDir: FileManager.default.temporaryDirectory, scope: { nil }, portal: { nil }))
        let content = MapContent(collectionId: "c1", title: "t", layers: [], geoJson: [:], packages: [],
                                 onlineBasemap: nil, onlineBasemapId: "own", mapId: "m", basemapOptions: [], bounds: nil)
        XCTAssertEqual(model.currentBasemapId(content: content), "own")
        model.pickBasemap("b1", ownId: "own")
        XCTAssertEqual(model.currentBasemapId(content: content), "b1")
        model.pickBasemap("b1", ownId: "own")
        XCTAssertEqual(model.currentBasemapId(content: content), "b1", "picking the same row again keeps it, as a radio does")
        model.pickBasemap("own", ownId: "own")
        XCTAssertNil(model.pickedBasemapId)
        XCTAssertEqual(model.currentBasemapId(content: content), "own")
    }

    func testTileURLMath() {
        // Charleston, WV at zoom 9, checked against the Web Mercator tile formula.
        let url = BasemapPreviews.tileURL("https://{s}.t/{z}/{x}/{y}.png?r={r}", lat: 38.35, lon: -81.63, zoom: 9)
        XCTAssertEqual(url, "https://a.t/9/139/196.png?r=")
        XCTAssertEqual(BasemapPreviews.tileURL("https://t/{z}/{x}/{-y}.png", lat: 38.35, lon: -81.63, zoom: 9), "https://t/9/139/315.png")
        XCTAssertEqual(BasemapPreviews.tileURL("https://t/{z}/{x}/{y}.png", lat: 89, lon: 200, zoom: 2), "https://t/2/3/0.png", "clamped to the grid")
        XCTAssertNil(BasemapPreviews.tileURL("https://t/style.json", lat: 0, lon: 0, zoom: 9))
        XCTAssertNil(BasemapPreviews.tileURL(nil, lat: 0, lon: 0, zoom: 9))
        XCTAssertEqual(BasemapPreviews.digest("x").count, 24)
    }
}
