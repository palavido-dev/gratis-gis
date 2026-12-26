// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class PictureAddressTests: XCTestCase {
    private let api = "https://portal.example/api"
    private func classify(_ a: String?, max: Int = 1000) -> PictureSource { PictureAddress.classify(a, apiBaseUrl: api, maxBytes: max) }

    func testAnHttpsPictureOnAnotherHostIsFetchedWithoutCredentials() {
        XCTAssertEqual(classify("https://images.example/cat.jpg"), .plain("https://images.example/cat.jpg"))
    }

    func testAnAddressUnderThePortalsApiIsFetchedWithTheSignedInClient() {
        XCTAssertEqual(classify("https://portal.example/api/files/cat.jpg"), .portal("https://portal.example/api/files/cat.jpg"))
        XCTAssertEqual(classify("/api/files/cat.jpg"), .portal("https://portal.example/api/files/cat.jpg"))
    }

    func testTheSameHostOutsideTheApiOrOnAnotherPortOrSchemeIsNotThePortalsOwn() {
        for a in ["https://portal.example/uploads/cat.jpg", "https://portal.example:8443/api/files/cat.jpg",
                  "https://portal.example/api-other/cat.jpg", "https://portal.example.evil.test/api/cat.jpg",
                  "https://portal.example/api/../uploads/cat.jpg"] {
            guard case .plain = classify(a) else { return XCTFail("\(a) should not be the portal's own: \(classify(a))") }
        }
    }

    func testTheHostIsNotCaseSensitive() {
        XCTAssertEqual(classify("https://PORTAL.example/api/files/cat.jpg"), .portal("https://PORTAL.example/api/files/cat.jpg"))
    }

    func testARelativeAddressResolvesAgainstThePortal() {
        XCTAssertEqual(classify("/uploads/cat.jpg"), .plain("https://portal.example/uploads/cat.jpg"))
        XCTAssertEqual(classify("//images.example/cat.jpg"), .plain("https://images.example/cat.jpg"))
    }

    func testHttpAndEverythingElseIsRefused() {
        for a in ["http://images.example/cat.jpg", "cat.jpg", "img/cat.jpg", "file:///sdcard/a.jpg", "javascript:alert(1)",
                  "ftp://x/a.jpg", "", "   ", "api:items/1/download"] as [String] {
            XCTAssertEqual(classify(a), .refused, a)
        }
        XCTAssertEqual(classify(nil), .refused)
    }

    func testABase64PictureIsDecodedInPlace() {
        let bytes = Data([1, 2, 3, 4, 5, 6, 7])
        XCTAssertEqual(classify("data:image/png;base64," + bytes.base64EncodedString()), .inline(bytes))
    }

    func testADataPictureThatIsTooBigNotBase64NotAnImageOrSvgIsRefused() {
        let big = Data(count: 2000).base64EncodedString()
        for a in ["data:image/png;base64,\(big)", "data:image/png,abc", "data:text/html;base64,PGI+",
                  "data:image/svg+xml;base64,PHN2Zz4=", "data:image/png;base64", "data:image/png;base64,"] {
            XCTAssertEqual(classify(a), .refused, a)
        }
    }
}
