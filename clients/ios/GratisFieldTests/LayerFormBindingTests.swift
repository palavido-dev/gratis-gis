// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class LayerFormBindingTests: XCTestCase {
    private func data(_ text: String) -> JSONValue? { JSONValue.parse(text) }

    func testABindingByKeyAloneAppliesAsBefore() {
        let d = data(#"{"formBindings":{"sites":{"formItemId":"f-key"}}}"#)
        XCTAssertEqual(LayerFormBinding.boundFormItemId(data: d, dataLayerId: "dl1", layerKey: "sites"), "f-key")
        XCTAssertNil(LayerFormBinding.boundFormItemId(data: d, dataLayerId: "dl1", layerKey: "other"))
    }

    func testALayersOwnEntryWinsOverTheKey() {
        let d = data(#"{"formBindings":{"sites":{"formItemId":"f-key"}},"layerForms":{"dl1|sites":{"formItemId":"f-own"}}}"#)
        XCTAssertEqual(LayerFormBinding.boundFormItemId(data: d, dataLayerId: "dl1", layerKey: "sites"), "f-own")
    }

    func testANullEntryMeansNoCustomFormAndDoesNotFallBack() {
        let d = data(#"{"formBindings":{"sites":{"formItemId":"f-key"}},"layerForms":{"dl1|sites":{"formItemId":null}}}"#)
        XCTAssertNil(LayerFormBinding.boundFormItemId(data: d, dataLayerId: "dl1", layerKey: "sites"))
    }

    func testTwoLayersWithOneKeyGetTheirOwnForms() {
        let d = data(#"{"formBindings":{"sites":{"formItemId":"f-key"}},"layerForms":{"dl1|sites":{"formItemId":"f-one"}}}"#)
        XCTAssertEqual(LayerFormBinding.boundFormItemId(data: d, dataLayerId: "dl1", layerKey: "sites"), "f-one")
        // The layer with no entry of its own keeps the shared key binding.
        XCTAssertEqual(LayerFormBinding.boundFormItemId(data: d, dataLayerId: "dl2", layerKey: "sites"), "f-key")
        // With no key binding at all, it has no custom form.
        let only = data(#"{"layerForms":{"dl1|sites":{"formItemId":"f-one"}}}"#)
        XCTAssertNil(LayerFormBinding.boundFormItemId(data: only, dataLayerId: "dl2", layerKey: "sites"))
    }

    func testARelatedChildLayerIsFoundByItsOwnItemAndKey() {
        let d = data(#"{"layerForms":{"dl1|visits":{"formItemId":"f-visit"}}}"#)
        XCTAssertEqual(LayerFormBinding.boundFormItemId(data: d, dataLayerId: "dl1", layerKey: "visits"), "f-visit")
        XCTAssertNil(LayerFormBinding.boundFormItemId(data: d, dataLayerId: "dl1", layerKey: "sites"))
    }

    func testAnEmptyOrNonTextIdCountsAsNone() {
        XCTAssertNil(LayerFormBinding.boundFormItemId(data: data(#"{"layerForms":{"dl1|a":{"formItemId":""}}}"#), dataLayerId: "dl1", layerKey: "a"))
        XCTAssertNil(LayerFormBinding.boundFormItemId(data: data(#"{"layerForms":{"dl1|a":{"formItemId":7}}}"#), dataLayerId: "dl1", layerKey: "a"))
        XCTAssertNil(LayerFormBinding.boundFormItemId(data: data(#"{"formBindings":{"a":{"formItemId":""}}}"#), dataLayerId: "dl1", layerKey: "a"))
        XCTAssertNil(LayerFormBinding.boundFormItemId(data: nil, dataLayerId: "dl1", layerKey: "a"))
    }
}
