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
    func testTappingThePickedBasemapAgainGoesBackToTheWebMapsOwn() {
        let model = MapViewModel(collectionId: "c1", repository: MapRepository(
            db: try! FieldDatabase(), supportDir: FileManager.default.temporaryDirectory,
            cacheDir: FileManager.default.temporaryDirectory, scope: { nil }, portal: { nil }))
        model.pickBasemap("b1")
        XCTAssertEqual(model.pickedBasemapId, "b1")
        model.pickBasemap("b2")
        XCTAssertEqual(model.pickedBasemapId, "b2")
        model.pickBasemap("b2")
        XCTAssertNil(model.pickedBasemapId)
    }
}
