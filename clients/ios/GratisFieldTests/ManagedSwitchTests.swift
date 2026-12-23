// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class ManagedSwitchTests: XCTestCase {
    private final class Box: @unchecked Sendable {
        var waiting: Int, drafts: Int, switched = 0
        init(_ w: Int, _ d: Int = 0) { waiting = w; drafts = d }
    }

    private func make(_ b: Box, send: @escaping () async -> ManagedSendResult = { .sent }) -> ManagedSwitch {
        ManagedSwitch(counts: { ManagedUnsent(waiting: b.waiting, drafts: b.drafts) }, sendNow: send, doSwitch: { b.switched += 1 })
    }

    func testNothingUnsentSwitchesAtOnce() async {
        let b = Box(0)
        let state = await make(b, send: { XCTFail("nothing to send"); return .sent }).apply()
        XCTAssertEqual(state, .switched)
        XCTAssertEqual(b.switched, 1)
    }

    func testUnsentWorkHoldsTheSwitchAndSaysWhatIsWaiting() async {
        let b = Box(3, 1)
        let state = await make(b).apply()
        XCTAssertEqual(state, .held(ManagedUnsent(waiting: 3, drafts: 1), unreachable: false, needsSignIn: false))
        XCTAssertEqual(b.switched, 0, "the session and the work are kept")
    }

    func testSendNowSwitchesOnceTheOutboxIsEmpty() async {
        let b = Box(3)
        let ms = make(b, send: { b.waiting = 0; return .sent })
        _ = await ms.apply()
        let state = await ms.sendAndRetry()
        XCTAssertEqual(state, .switched)
        XCTAssertEqual(b.switched, 1)
    }

    func testAnUnreachablePortalKeepsTheSessionAndTheWork() async {
        let b = Box(3)
        let state = await make(b, send: { .failed }).sendAndRetry()
        XCTAssertEqual(state, .held(ManagedUnsent(waiting: 3, drafts: 0), unreachable: true, needsSignIn: false))
        XCTAssertEqual(b.switched, 0)
    }

    func testAnExpiredSignInOffersSigningInAgain() async {
        let b = Box(3)
        let state = await make(b, send: { .needsSignIn }).sendAndRetry()
        XCTAssertEqual(state, .held(ManagedUnsent(waiting: 3, drafts: 0), unreachable: false, needsSignIn: true))
        XCTAssertEqual(b.switched, 0)
    }

    func testADraftOnlyPhoneIsNotTrapped() async {
        // Send now cannot send a draft, so the hold must have a way out: switching anyway.
        let b = Box(0, 1)
        let ms = make(b)
        let held = await ms.apply()
        XCTAssertEqual(held, .held(ManagedUnsent(waiting: 0, drafts: 1), unreachable: false, needsSignIn: false))
        XCTAssertEqual(b.switched, 0)
        let state = await ms.switchAnyway()
        XCTAssertEqual(state, .switched)
        XCTAssertEqual(b.switched, 1)
    }

    func testARecordTheServerKeepsRefusingIsNotATrapEither() async {
        let b = Box(1)
        let ms = make(b)
        let held = await ms.sendAndRetry()
        XCTAssertEqual(held, .held(ManagedUnsent(waiting: 1, drafts: 0), unreachable: false, needsSignIn: false))
        let state = await ms.switchAnyway()
        XCTAssertEqual(state, .switched)
    }

    func testLookingAgainSwitchesWhenTheWorkIsGone() async {
        let b = Box(0, 1)
        let ms = make(b)
        _ = await ms.apply()
        b.drafts = 0
        let state = await ms.apply()
        XCTAssertEqual(state, .switched)
    }

    func testPlainHttpIsIgnoredEvenOnAPrivateNetwork() {
        XCTAssertNil(ManagedConfig.parse(["portal_url": "http://10.1.2.3"]).portalUrl)
        XCTAssertNil(ManagedConfig.parse(["portal_url": "http://portal.local"]).portalUrl)
        XCTAssertNil(ManagedConfig.parse(["portal_url": "http://localhost:3000"]).portalUrl)
        XCTAssertFalse(ManagedConfig.parse(["portal_url": "http://10.1.2.3", "lock_portal_url": true]).locked)
    }
}
