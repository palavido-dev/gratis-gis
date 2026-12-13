// SPDX-License-Identifier: AGPL-3.0-or-later
import UIKit
import XCTest
@testable import GratisField

final class SignatureRenderTests: XCTestCase {
    func testTheSignaturePictureIsCroppedToTheInkNotTheWholePad() throws {
        // A scrawl in one corner of a big pad: the picture is the scrawl and a margin, not the pad.
        let strokes = [[CGPoint(x: 300, y: 200), CGPoint(x: 360, y: 230), CGPoint(x: 420, y: 205)]]
        let data = try XCTUnwrap(SignaturePadSheet.render(strokes: strokes))
        let image = try XCTUnwrap(UIImage(data: data))
        // Ink 120 by 30 plus a 16 point margin each side: the picture is 152 by 62 whatever the screen scale.
        XCTAssertEqual(image.size.width / image.size.height, 152.0 / 62.0, accuracy: 0.05, "the shape of the ink with its margin, not of the pad")
        XCTAssertGreaterThan(image.size.width, image.size.height, "a signature is wide, not a sliver")
    }

    func testAnEmptyPadMakesNoPicture() {
        XCTAssertNil(SignaturePadSheet.render(strokes: []))
    }
}
