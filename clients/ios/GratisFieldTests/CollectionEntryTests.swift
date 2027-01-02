// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// How a collection opens, the same cases as Android's `CollectionEntryTest`.
final class CollectionEntryTests: XCTestCase {
    private func layer(_ key: String, geometry: String?, addable: Bool = true, data: String = "dl") -> LayerRecord {
        LayerRecord(collectionId: "c", dataLayerId: data, layerKey: key, label: key, geometryType: geometry, fieldsJson: "[]",
                    schemaHash: "h", editingPolicy: "all-rows", addable: addable, boundFormItemId: nil, syncVersion: nil, syncBboxJson: nil)
    }

    private func data(_ json: String) -> JSONValue? { JSONValue.parse(json) }

    func testAnExplicitEntryWins() {
        let spatial = [layer("p", geometry: "Point")]
        XCTAssertEqual(CollectionEntryRules.resolve(data: data(#"{"entry":"form","mapId":"m"}"#), layers: spatial), .form)
        XCTAssertEqual(CollectionEntryRules.resolve(data: data(#"{"entry":"map","mapId":"m"}"#), layers: [layer("t", geometry: nil)]), .map)
        XCTAssertEqual(CollectionEntryRules.resolve(data: data(#"{"entry":"map"}"#), layers: spatial), .form, "map without a map is form-first")
    }

    func testAutoDecidesFromTheMapAndTheAddableLayers() {
        let auto = data(#"{"entry":"auto","mapId":"m"}"#)
        XCTAssertEqual(CollectionEntryRules.resolve(data: auto, layers: [layer("p", geometry: "Point")]), .map)
        XCTAssertEqual(CollectionEntryRules.resolve(data: auto, layers: [layer("t", geometry: nil)]), .form, "only tables to add to")
        XCTAssertEqual(CollectionEntryRules.resolve(data: auto, layers: [layer("p", geometry: "Point"), layer("t", geometry: nil)]), .map)
        XCTAssertEqual(CollectionEntryRules.resolve(data: auto, layers: [layer("p", geometry: "Point", addable: false)]), .map, "nothing addable: the map is all there is")
        XCTAssertEqual(CollectionEntryRules.resolve(data: data(#"{"mapId":"m"}"#), layers: []), .map, "layers not known yet")
        XCTAssertEqual(CollectionEntryRules.resolve(data: data(#"{"targets":[]}"#), layers: []), .form, "no map at all")
        XCTAssertEqual(CollectionEntryRules.resolve(data: nil, layers: []), .form)
    }

    func testARelatedTableNeverMakesACollectionFormFirst() {
        let link = RelatedLink(dataLayerId: "dl", childLayerKey: "visits", parentLayerKey: "sites", fkColumn: "site", recordName: "Visit", label: "Visits")
        let layers = [layer("sites", geometry: "Point", addable: false), layer("visits", geometry: nil)]
        XCTAssertEqual(CollectionEntryRules.resolve(data: data(#"{"mapId":"m"}"#), layers: layers, links: [link]), .map)
        XCTAssertEqual(CollectionEntryRules.formTargets(layers, links: [link]).map(\.layerKey), [])
        XCTAssertEqual(CollectionEntryRules.formTargets(layers).map(\.layerKey), ["visits"])
    }

    func testFormTargetsAreTheAddableTablesAndPointLayers() {
        let layers = [layer("p", geometry: "Point"), layer("t", geometry: nil), layer("u", geometry: nil, addable: false), layer("q", geometry: "Point", addable: false)]
        XCTAssertEqual(CollectionEntryRules.formTargets(layers).map(\.layerKey), ["p", "t"])
    }

    func testACollectionOfOnlyPointLayersHasStartTargets() {
        XCTAssertEqual(CollectionEntryRules.formTargets([layer("p", geometry: "Point")]).map(\.layerKey), ["p"])
    }

    func testLinesAndPolygonsNeedAMapAndAreNotOffered() {
        XCTAssertEqual(CollectionEntryRules.formTargets([layer("l", geometry: "LineString"), layer("g", geometry: "Polygon")]).map(\.layerKey), [])
    }

    func testTargetsAndUsability() throws {
        func item(_ json: String) throws -> ItemSummary { try JSONDecoder().decode(ItemSummary.self, from: Data(json.utf8)) }
        let form = try item(#"{"id":"a","title":"A","type":"data_collection","data":{"targets":[{"dataLayerId":"d1","layerKey":"t"},{"dataLayerId":"d2","layerKey":""},{"layerKey":"x"}]}}"#)
        XCTAssertEqual(form.targets, [CollectionTarget(dataLayerId: "d1", layerKey: "t"), CollectionTarget(dataLayerId: "d2", layerKey: nil)])
        XCTAssertTrue(form.isUsable)
        XCTAssertFalse(try item(#"{"id":"b","title":"B","type":"data_collection","data":{"targets":[]}}"#).isUsable)
        XCTAssertTrue(try item(#"{"id":"c","title":"C","type":"data_collection","data":{"mapId":"m"}}"#).isUsable)
    }
}

final class FormFetchProblemTests: XCTestCase {
    func testALostConnectionIsToldAsNeedingOne() {
        XCTAssertEqual(FormFetchProblem(URLError(.notConnectedToInternet)), .noConnection)
        XCTAssertEqual(FormFetchProblem(URLError(.timedOut)), .noConnection)
    }

    func testAnExpiredSignInAsksForANewOne() {
        XCTAssertEqual(FormFetchProblem(PortalError.auth(status: 401, message: "expired", code: nil)), .signIn)
    }

    func testARefusalSaysTheAccountHasNoAccess() {
        XCTAssertEqual(FormFetchProblem(PortalError.auth(status: 403, message: "forbidden", code: nil)), .noAccess)
        // A collection deleted or unshared since the list loaded answers 404.
        XCTAssertEqual(FormFetchProblem(PortalError.notFound(message: "gone")), .noAccess)
    }

    func testAnythingElseSaysItCouldNotFetchAndToTryAgain() {
        XCTAssertEqual(FormFetchProblem(PortalError.server(status: 500, message: "boom")), .other)
        XCTAssertEqual(FormFetchProblem(CocoaError(.fileReadUnknown)), .other)
    }
}
