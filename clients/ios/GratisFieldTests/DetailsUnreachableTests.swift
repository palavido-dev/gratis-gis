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
