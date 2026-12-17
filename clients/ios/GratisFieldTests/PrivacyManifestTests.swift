// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class PrivacyManifestTests: XCTestCase {
    /// The App Store rejects an upload without the privacy manifest, so check it really lands in the app bundle.
    func testThePrivacyManifestIsInTheAppBundle() {
        let bundle = Bundle(for: AppModel.self)
        XCTAssertNotNil(bundle.url(forResource: "PrivacyInfo", withExtension: "xcprivacy"))
    }
}
