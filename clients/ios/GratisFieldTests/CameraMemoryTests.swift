// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class CameraMemoryTests: XCTestCase {
    private func defaults() -> UserDefaults {
        let name = "camera-memory-tests-\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return d
    }

    func testAViewIsKeptPerCollection() {
        let d = defaults()
        XCTAssertNil(CameraMemory.saved("a", defaults: d))
        CameraMemory.save("a", .init(lat: 38.9, lon: -79.9, zoom: 13.5, bearing: 20), defaults: d)
        CameraMemory.save("b", .init(lat: 1, lon: 2, zoom: 5, bearing: 0), defaults: d)
        XCTAssertEqual(CameraMemory.saved("a", defaults: d), .init(lat: 38.9, lon: -79.9, zoom: 13.5, bearing: 20))
        XCTAssertEqual(CameraMemory.saved("b", defaults: d)?.zoom, 5)
    }

    func testAnImpossibleViewIsNotUsed() {
        let d = defaults()
        CameraMemory.save("a", .init(lat: 400, lon: 0, zoom: 5, bearing: 0), defaults: d)
        XCTAssertNil(CameraMemory.saved("a", defaults: d))
    }

    func testSigningOutForgetsEveryView() {
        let d = defaults()
        CameraMemory.save("a", .init(lat: 1, lon: 2, zoom: 5, bearing: 0), defaults: d)
        CameraMemory.clearAll(defaults: d)
        XCTAssertNil(CameraMemory.saved("a", defaults: d))
    }
}
