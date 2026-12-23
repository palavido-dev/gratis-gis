// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class ManagedSwitchTests: XCTestCase {
    private final class Box: @unchecked Sendable { var left: Int; var switched = 0; init(_ n: Int) { left = n } }

    func testNothingUnsentSwitchesAtOnce() async {
        let b = Box(0)
        let ms = ManagedSwitch(unsent: { b.left }, sendNow: { XCTFail("nothing to send") }, doSwitch: { b.switched += 1 })
        let state = await ms.apply()
        XCTAssertEqual(state, .switched)
        XCTAssertEqual(b.switched, 1)
    }

    func testUnsentWorkHoldsTheSwitchAndSaysHowMuch() async {
        let b = Box(3)
        let ms = ManagedSwitch(unsent: { b.left }, sendNow: {}, doSwitch: { b.switched += 1 })
        let state = await ms.apply()
        XCTAssertEqual(state, .held(unsent: 3, unreachable: false))
        XCTAssertEqual(b.switched, 0, "the session and the work are kept")
    }

    func testSendNowSwitchesOnceTheOutboxIsEmpty() async {
        let b = Box(3)
        let ms = ManagedSwitch(unsent: { b.left }, sendNow: { b.left = 0 }, doSwitch: { b.switched += 1 })
        _ = await ms.apply()
        let state = await ms.sendAndRetry()
        XCTAssertEqual(state, .switched)
        XCTAssertEqual(b.switched, 1)
    }

    func testAnUnreachablePortalKeepsTheSessionAndTheWork() async {
        let b = Box(3)
        let ms = ManagedSwitch(unsent: { b.left }, sendNow: {}, doSwitch: { b.switched += 1 })
        _ = await ms.apply()
        let state = await ms.sendAndRetry()
        XCTAssertEqual(state, .held(unsent: 3, unreachable: true))
        XCTAssertEqual(b.switched, 0)
    }

    func testAPartialSendStaysHeld() async {
        let b = Box(3)
        let ms = ManagedSwitch(unsent: { b.left }, sendNow: { b.left = 1 }, doSwitch: { b.switched += 1 })
        let state = await ms.sendAndRetry()
        XCTAssertEqual(state, .held(unsent: 1, unreachable: true))
        XCTAssertEqual(b.switched, 0)
    }

    func testPlainHttpIsIgnoredEvenOnAPrivateNetwork() {
        XCTAssertNil(ManagedConfig.parse(["portal_url": "http://10.1.2.3"]).portalUrl)
        XCTAssertNil(ManagedConfig.parse(["portal_url": "http://portal.local"]).portalUrl)
        XCTAssertNil(ManagedConfig.parse(["portal_url": "http://localhost:3000"]).portalUrl)
        XCTAssertFalse(ManagedConfig.parse(["portal_url": "http://10.1.2.3", "lock_portal_url": true]).locked)
    }
}
