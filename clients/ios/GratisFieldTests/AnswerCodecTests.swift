// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class AnswerCodecTests: XCTestCase {
    func testHexAndInfinityAreNotNumbers() {
        XCTAssertEqual(AnswerCodec.fromText(.number, "0x10"), .string("0x10"))
        XCTAssertEqual(AnswerCodec.fromText(.number, "inf"), .string("inf"))
        XCTAssertEqual(AnswerCodec.fromText(.number, "12.5"), .number(12.5))
    }

    func testBooleansAlsoReadSavedText() {
        XCTAssertEqual(AnswerCodec.toBoolean(.string("true")), true)
        XCTAssertEqual(AnswerCodec.toBoolean(.string("false")), false)
        XCTAssertNil(AnswerCodec.toBoolean(.string("yes")))
        XCTAssertEqual(AnswerCodec.toBoolean(.bool(false)), false)
    }
}
