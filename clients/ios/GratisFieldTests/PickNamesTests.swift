// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class PickNamesTests: XCTestCase {
    private var file: URL!
    private let pick = PickAnswer.Pick(itemId: "item", layerKey: "layer", featureId: "f1")

    override func setUp() {
        super.setUp()
        file = FileManager.default.temporaryDirectory.appendingPathComponent("pick-names-\(UUID().uuidString).json")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: file)
        super.tearDown()
    }

    func testANameKeptIsFoundAgainByThePersonWhoPickedIt() {
        let names = PickNames(file: file)
        XCTAssertNil(names.recall(account: "a", pick: pick))
        names.remember(account: "a", pick: pick, name: "Main valve")
        XCTAssertEqual(names.recall(account: "a", pick: pick), "Main valve")
        // Another instance reads the same file (the app was restarted).
        XCTAssertEqual(PickNames(file: file).recall(account: "a", pick: pick), "Main valve")
    }

    func testAnotherAccountNeverSeesTheName() {
        let names = PickNames(file: file)
        names.remember(account: "a", pick: pick, name: "Main valve")
        XCTAssertNil(names.recall(account: "b", pick: pick))
        XCTAssertNil(names.recall(account: "a", pick: PickAnswer.Pick(itemId: "item", layerKey: "layer", featureId: "f2")))
    }

    func testANameIsDroppedWhenAccessIsLostAndAllOfThemOnSignOut() {
        let names = PickNames(file: file)
        let other = PickAnswer.Pick(itemId: "item", layerKey: "layer", featureId: "f2")
        names.remember(account: "a", pick: pick, name: "Main valve")
        names.remember(account: "a", pick: other, name: "Hydrant")
        names.forget(account: "a", pick: pick)
        XCTAssertNil(names.recall(account: "a", pick: pick))
        XCTAssertEqual(names.recall(account: "a", pick: other), "Hydrant")
        names.clear()
        XCTAssertNil(names.recall(account: "a", pick: other))
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    }

    func testOnlyTheNewestNamesAreKeptAndBlankOnesNever() {
        let names = PickNames(file: file)
        for i in 1...(PickNames.cap + 5) {
            names.remember(account: "a", pick: PickAnswer.Pick(itemId: "item", layerKey: "layer", featureId: "f\(i)"), name: "Name \(i)")
        }
        XCTAssertNil(names.recall(account: "a", pick: PickAnswer.Pick(itemId: "item", layerKey: "layer", featureId: "f1")))
        let last = PickNames.cap + 5
        XCTAssertEqual(names.recall(account: "a", pick: PickAnswer.Pick(itemId: "item", layerKey: "layer", featureId: "f\(last)")), "Name \(last)")
        names.remember(account: "a", pick: pick, name: "   ")
        XCTAssertNil(names.recall(account: "a", pick: pick))
    }

    func testAnUnreadableFileReadsAsNoNames() throws {
        try Data("not json".utf8).write(to: file)
        let names = PickNames(file: file)
        XCTAssertNil(names.recall(account: "a", pick: pick))
        names.remember(account: "a", pick: pick, name: "Main valve")
        XCTAssertEqual(names.recall(account: "a", pick: pick), "Main valve")
    }
}
