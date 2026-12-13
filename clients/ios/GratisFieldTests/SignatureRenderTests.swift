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
        let scale = image.scale
        XCTAssertEqual(image.size.width * scale, (120 + 32) * scale, accuracy: 1, "ink 120 wide plus a 16 point margin each side")
        XCTAssertGreaterThan(image.size.width, image.size.height, "a signature is wide, not a sliver")
    }

    func testAnEmptyPadMakesNoPicture() {
        XCTAssertNil(SignaturePadSheet.render(strokes: []))
    }
}
