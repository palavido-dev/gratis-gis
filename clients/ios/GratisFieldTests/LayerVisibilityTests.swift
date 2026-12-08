// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class LayerVisibilityTests: XCTestCase {
    private func spec(_ key: String, visible: Bool = true) -> MapLayerSpec {
        MapLayerSpec(dataLayerId: "d", layerKey: key, title: key, kind: .point, visible: visible, color: "#3b7a57", look: nil)
    }

    private func freshDefaults() -> UserDefaults {
        let name = "layer-visibility-\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return d
    }

    func testNothingSavedFollowsTheWebMapDefaults() {
        let on = LayerVisibility.apply([spec("a"), spec("b", visible: false)], saved: [:])
        XCTAssertEqual(on, ["d/a"])
    }

    func testAPersonsChoiceBeatsTheDefaultBothWays() {
        let on = LayerVisibility.apply([spec("a"), spec("b", visible: false), spec("c")], saved: ["d/a": false, "d/b": true])
        XCTAssertEqual(on, ["d/b", "d/c"], "a layer added later (c) follows its own default")
    }

    func testChoicesAreKeptPerCollection() {
        let d = freshDefaults()
        LayerVisibility.save("c1", id: "d/a", on: false, isDefault: false, defaults: d)
        LayerVisibility.save("c1", id: "d/b", on: true, isDefault: false, defaults: d)
        LayerVisibility.save("c2", id: "d/a", on: true, isDefault: false, defaults: d)
        XCTAssertEqual(LayerVisibility.saved("c1", defaults: d), ["d/a": false, "d/b": true])
        XCTAssertEqual(LayerVisibility.saved("c2", defaults: d), ["d/a": true])
        XCTAssertEqual(LayerVisibility.saved("c3", defaults: d), [:])
    }

    func testSwitchingBackToTheDefaultRemovesTheEntry() {
        let d = freshDefaults()
        // Default on: off pins it off, on again hands it back to the web map.
        LayerVisibility.save("c1", id: "d/a", on: false, isDefault: false, defaults: d)
        XCTAssertEqual(LayerVisibility.saved("c1", defaults: d), ["d/a": false])
        LayerVisibility.save("c1", id: "d/a", on: true, isDefault: true, defaults: d)
        XCTAssertEqual(LayerVisibility.saved("c1", defaults: d), [:])
        XCTAssertNil(d.dictionary(forKey: LayerVisibility.key)?["c1"], "an empty collection leaves no entry")
    }

    func testClearAllForgetsEveryCollection() {
        let d = freshDefaults()
        LayerVisibility.save("c1", id: "d/a", on: false, isDefault: false, defaults: d)
        LayerVisibility.save("c2", id: "d/b", on: true, isDefault: false, defaults: d)
        LayerVisibility.clearAll(defaults: d)
        XCTAssertEqual(LayerVisibility.saved("c1", defaults: d), [:])
        XCTAssertEqual(LayerVisibility.saved("c2", defaults: d), [:])
        XCTAssertNil(d.object(forKey: LayerVisibility.key))
    }
}
