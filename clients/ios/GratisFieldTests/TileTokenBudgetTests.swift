// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class TileTokenBudgetTests: XCTestCase {
    func testAFreshTokenInTimeIsUsed() async {
        let t = await TileTokenBudget.token(seconds: 2, fresh: { "fresh" }, fallback: { "old" })
        XCTAssertEqual(t, "fresh")
    }

    func testASlowRefreshFallsBackToTheTokenHeldNow() async {
        let began = Date()
        let t = await TileTokenBudget.token(seconds: 0.2, fresh: {
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            return "fresh"
        }, fallback: { "old" })
        XCTAssertEqual(t, "old")
        XCTAssertLessThan(Date().timeIntervalSince(began), 2, "it did not wait for the slow refresh")
    }

    func testNoTokenAtAllIsNil() async {
        let t = await TileTokenBudget.token(seconds: 2, fresh: { nil }, fallback: { nil })
        XCTAssertNil(t)
    }
}
