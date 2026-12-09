// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

/// A tap that finds nothing says "gone" only when the portal answered that it is gone.
final class DetailsUnreachableTests: XCTestCase {
    func testAServerErrorOrAThrottleOrAMissingConnectionIsUnreachable() {
        XCTAssertTrue(AppModel.isUnreachable(PortalError.server(status: 502, message: "Bad Gateway")))
        XCTAssertTrue(AppModel.isUnreachable(PortalError.rateLimit(status: 429, message: "slow down", retryAfterSeconds: 3)))
        XCTAssertTrue(AppModel.isUnreachable(URLError(.notConnectedToInternet)))
        XCTAssertTrue(AppModel.isUnreachable(URLError(.timedOut)))
    }

    func testAnAnswerThatTheFeatureIsNotThereIsNotUnreachable() {
        XCTAssertFalse(AppModel.isUnreachable(PortalError.notFound(message: "no such feature")))
        XCTAssertFalse(AppModel.isUnreachable(PortalError.auth(status: 403, message: "no", code: nil)))
    }
}

extension DetailsUnreachableTests {
    /// The last attempt decides: a 502 first and "no such feature" second is gone, not unreachable.
    func testTheLastAttemptDecides() {
        var unreachable = false
        for error in [PortalError.server(status: 502, message: "Bad Gateway"), PortalError.notFound(message: "gone")] as [Error] {
            unreachable = AppModel.liveFailure(error).unreachable
        }
        XCTAssertFalse(unreachable)
        XCTAssertEqual(AppModel.liveFailure(PortalError.server(status: 502, message: "x")).text, "The portal could not be reached.")
    }
}
