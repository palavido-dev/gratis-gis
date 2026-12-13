// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class CollectionSearchTests: XCTestCase {
    private func item(_ title: String, tags: [String] = [], description: String? = nil) -> CollectionSummary {
        CollectionSummary(id: title, title: title, description: description, downloaded: false, dataJson: nil, tags: tags)
    }

    private lazy var items = [
        item("Stormwater Sampling", tags: ["water", "quarterly"]),
        item("Crew Daily Check-in", description: "Morning safety check"),
        item("Tree Inventory", tags: ["Parks"]),
    ]

    private func titles(_ q: String) -> [String] { CollectionSearch.filter(items, query: q).map(\.title) }

    func testBlankShowsEverything() { XCTAssertEqual(titles("   ").count, 3) }
    func testMatchesTitleInAnyCase() { XCTAssertEqual(titles("STORM"), ["Stormwater Sampling"]) }
    func testMatchesTags() { XCTAssertEqual(titles("parks"), ["Tree Inventory"]) }
    func testMatchesDescription() { XCTAssertEqual(titles("safety"), ["Crew Daily Check-in"]) }
    func testEveryWordMustMatchInAnyOrder() {
        XCTAssertEqual(titles("water storm"), ["Stormwater Sampling"])
        XCTAssertEqual(titles("storm parks"), [])
    }

    func testAGroupKeepsOnlyItsCollectionsAndNilKeepsAll() {
        XCTAssertEqual(CollectionSearch.inGroup(items, ids: ["Tree Inventory"]).map(\.title), ["Tree Inventory"])
        XCTAssertEqual(CollectionSearch.inGroup(items, ids: nil).count, 3)
    }

    func testMergeCarriesTagsAndVersionFromThePortal() {
        let net = ItemSummary(id: "a", title: "A", type: "data_collection", description: "d", updatedAt: "2026-12-01", ownerId: nil, data: nil, tags: ["x"])
        let merged = CollectionsRepository.merge(network: [net], local: [])
        XCTAssertEqual(merged.first?.tags, ["x"])
        XCTAssertEqual(merged.first?.updatedAt, "2026-12-01")
    }

    func testRememberedTagsComeBackForDeviceOnlyRows() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("previews-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: dir) }
        let previews = CollectionPreviews(directory: dir)
        let net = ItemSummary(id: "a", title: "A", type: "data_collection", description: "wet", updatedAt: "v1", ownerId: nil, data: nil, tags: ["creek"])
        await previews.saveMeta([net])
        let back = await previews.withMeta([item("a")])
        XCTAssertEqual(back.first?.tags, ["creek"])
        XCTAssertEqual(back.first?.description, "wet")
        XCTAssertEqual(back.first?.updatedAt, "v1")
    }
}
