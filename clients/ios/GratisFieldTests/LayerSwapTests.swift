// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// An update swaps a collection's layers and saves the rows that go with them (links, access, rules) in one step.
final class LayerSwapTests: XCTestCase {
    private func layer(_ key: String, label: String) -> LayerRecord {
        LayerRecord(collectionId: "c1", dataLayerId: "dl", layerKey: key, label: label, geometryType: "Point", fieldsJson: "[]",
                    schemaHash: "h", editingPolicy: "all-rows", addable: true, boundFormItemId: nil)
    }

    private func row(_ id: String, _ json: String) -> FormRecord {
        FormRecord(id: id, schemaJson: json, requiredEngineVersion: nil, cachedAt: "t")
    }

    func testTheNewLayersAndTheirRowsAreSavedTogether() async throws {
        let db = try FieldDatabase()
        try await db.replaceLayers(collectionId: "c1", with: [layer("a", label: "Old")], alongside: [row("links", "old")])
        try await db.replaceLayers(collectionId: "c1", with: [layer("b", label: "New")], alongside: [row("links", "new")])
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertEqual(layers.map(\.layerKey), ["b"])
        let links = try await db.form(id: "links")
        XCTAssertEqual(links?.schemaJson, "new")
    }

    /// An update that stops between the layers and the rows must leave the old set whole.
    func testAnUpdateThatFailsPartWayLeavesTheOldLayersAndRows() async throws {
        let db = try FieldDatabase()
        try await db.replaceLayers(collectionId: "c1", with: [layer("a", label: "Old")], alongside: [row("links", "old")])
        // Two layers with the same key cannot both be saved: the second insert fails after the first went in.
        do {
            try await db.replaceLayers(collectionId: "c1", with: [layer("b", label: "New"), layer("b", label: "Twin")],
                                       alongside: [row("links", "new")])
            XCTFail("the swap should have failed")
        } catch {}
        let layers = try await db.layers(collectionId: "c1")
        XCTAssertEqual(layers.map(\.layerKey), ["a"])
        XCTAssertEqual(layers.first?.label, "Old")
        let links = try await db.form(id: "links")
        XCTAssertEqual(links?.schemaJson, "old")
    }
}
