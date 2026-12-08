// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class AppVersionTests: XCTestCase {
    func testTheAppLabelHasVersionAndBuild() {
        XCTAssertEqual(AppVersion.label(short: "0.0.5", build: "501"), "0.0.5 (501)")
        XCTAssertEqual(AppVersion.label(short: "0.0.5", build: nil), "0.0.5")
        XCTAssertEqual(AppVersion.label(short: nil, build: "1"), "? (1)")
    }

    func testThePortalVersionGetsAVOnlyWhenItIsANumber() {
        XCTAssertEqual(AppVersion.portalLabel("2.1.2"), "v2.1.2")
        XCTAssertEqual(AppVersion.portalLabel("v2.1.2"), "v2.1.2")
        XCTAssertEqual(AppVersion.portalLabel("android-v0.3.0"), "android-v0.3.0")
    }
}

final class FindFeatureTests: XCTestCase {
    private func row(_ key: String, _ json: String) -> FeatureRecord {
        FeatureRecord(collectionId: "c", dataLayerId: "dl", layerKey: "pts", globalId: key, featureJson: json, cachedAt: "t")
    }

    func testCenterOfADraftShape() {
        let c = AppModel.center(ofGeometry: "{\"type\":\"Point\",\"coordinates\":[-79.8,38.9]}")
        XCTAssertEqual(c?.lat ?? 0, 38.9, accuracy: 1e-9)
        XCTAssertEqual(c?.lon ?? 0, -79.8, accuracy: 1e-9)
        XCTAssertNil(AppModel.center(ofGeometry: nil))
    }

    func testAFeatureIsFoundByIdInAnotherLayerOrCase() async throws {
        let db = try FieldDatabase()
        try await db.insertFeatures([row("BF480F6A", "{\"type\":\"Feature\",\"geometry\":null,\"properties\":{}}")])
        let found = try await db.locateFeature(collectionId: "c", globalId: "bf480f6a")
        XCTAssertEqual(found?.globalId, "BF480F6A")
        let none = try await db.locateFeature(collectionId: "c", globalId: "zzz")
        XCTAssertNil(none)
    }
}

final class ResolvedLayerTests: XCTestCase {
    private func layer(_ key: String) -> LayerRecord {
        LayerRecord(collectionId: "c", dataLayerId: "dl", layerKey: key, label: key, geometryType: "Point",
                    fieldsJson: "[]", schemaHash: "h", editingPolicy: "open", addable: true, boundFormItemId: nil)
    }

    func testAFoundCopyBringsItsOwnLayer() {
        let found = FeatureRecord(collectionId: "c", dataLayerId: "dl", layerKey: "b", globalId: "X", featureJson: "{}", cachedAt: "t")
        XCTAssertEqual(AppModel.layer(of: found, in: [layer("a"), layer("b")], else: layer("a")).layerKey, "b")
        XCTAssertEqual(AppModel.layer(of: found, in: [layer("a")], else: layer("a")).layerKey, "a")
    }

    func testTheIdItselfIsFoundBeforeRowsThatMentionIt() async throws {
        let db = try FieldDatabase()
        var rows = (0..<30).map {
            FeatureRecord(collectionId: "c", dataLayerId: "dl", layerKey: "kids", globalId: "kid\($0)",
                          featureJson: "{\"properties\":{\"parent\":\"P1\"}}", cachedAt: "t")
        }
        rows.append(FeatureRecord(collectionId: "c", dataLayerId: "dl", layerKey: "parents", globalId: "p1", featureJson: "{}", cachedAt: "t"))
        try await db.insertFeatures(rows)
        let found = try await db.locateFeature(collectionId: "c", globalId: "P1")
        XCTAssertEqual(found?.layerKey, "parents")
        XCTAssertEqual(found?.globalId, "p1")
    }
}
