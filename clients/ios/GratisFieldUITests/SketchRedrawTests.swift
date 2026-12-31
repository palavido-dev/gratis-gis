// SPDX-License-Identifier: AGPL-3.0-or-later
import UIKit
import XCTest

/// A vertex added on a map that is standing still must be drawn at once. (Matt, Dec 30, iPhone 1.6.0: the Vertices count
/// went up each time, but the dot, the line and the area only showed after the map was moved.) The count is not proof,
/// so this looks at the pixels of the map itself, with nothing touching the map between the shots.
///
/// The app writes what it did to the run's app.log ("sketch:" lines: the screen update that saw the vertex, the shape
/// set on the source, and the frames drawn after it), so a failure shows which of those did not happen.
final class SketchRedrawTests: FieldUITestCase {
    func testAVertexAddedOnAStillMapIsDrawnWithoutMovingTheMap() {
        launchAndSignIn()
        openMap()
        element("capture.add").tap()
        let pick = button(startingWith: "Sample polygons")
        XCTAssertTrue(waitFor(pick, 15), "the layer picker did not list Sample polygons")
        XCTAssertTrue(waitUntilStill(pick), "the layer picker kept moving")
        dismissLocationAlert()
        pick.tap()
        dismissLocationAlert()
        let add = app.buttons["Add vertex"]
        XCTAssertTrue(waitFor(add, 20), "the placing bar did not open for Sample polygons")
        Thread.sleep(forTimeInterval: 2)
        // The map above the placing bar: the whole width, from below the top buttons to just above the bar.
        let window = app.windows.firstMatch.frame
        let region = CGRect(x: 0, y: window.height * 0.15, width: window.width, height: max(40, add.frame.minY - 120 - window.height * 0.15))
        // Three vertices. Between them the map is moved by a tap and left to settle; around each Add vertex press nothing touches
        // the map. After each press the map must change within three seconds.
        for n in 1...3 {
            if n > 1 {
                // A tap on the map brings that spot under the cross (a camera move). Let it settle, so the map stands still again
                // and the new vertex is a different spot than the last.
                let x = n == 2 ? window.width * 0.25 : window.width * 0.75
                app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: region.midY)).tap()
                Thread.sleep(forTimeInterval: 2.5)
            }
            logMarker("vertex \(n): before the tap")
            let before = XCUIScreen.main.screenshot()
            add.tap()
            logMarker("vertex \(n): tapped")
            var changed = 0
            var seconds = 0.0
            while seconds < 3 && changed < Self.enoughPixels {
                Thread.sleep(forTimeInterval: 0.25)
                seconds += 0.25
                changed = Self.changedPixels(before, XCUIScreen.main.screenshot(), in: region)
            }
            shot("vertex-\(n)-after-\(Int(seconds * 1000))ms")
            logMarker("vertex \(n): \(changed) map pixels changed after \(Int(seconds * 1000)) ms")
            XCTAssertGreaterThanOrEqual(changed, Self.enoughPixels,
                "vertex \(n): the map did not draw the new vertex within 3 s of Add vertex (\(changed) pixels changed)")
        }
    }

    /// A dot with its ring is about 20 points across, which is over a thousand pixels at three times; a fraction of that is plenty.
    private static let enoughPixels = 150

    /// How many pixels in `region` (in points) differ clearly between two shots.
    private static func changedPixels(_ a: XCUIScreenshot, _ b: XCUIScreenshot, in region: CGRect) -> Int {
        guard let ia = a.image.cgImage, let ib = b.image.cgImage, ia.width == ib.width, ia.height == ib.height else { return 0 }
        let scale = CGFloat(ia.width) / a.image.size.width
        let crop = CGRect(x: region.minX * scale, y: region.minY * scale, width: region.width * scale, height: region.height * scale)
            .intersection(CGRect(x: 0, y: 0, width: ia.width, height: ia.height))
        guard let ca = ia.cropping(to: crop), let cb = ib.cropping(to: crop) else { return 0 }
        func bytes(_ image: CGImage) -> [UInt8] {
            var data = [UInt8](repeating: 0, count: image.width * image.height * 4)
            let context = CGContext(data: &data, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4,
                                    space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
            context?.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
            return data
        }
        let pa = bytes(ca), pb = bytes(cb)
        var count = 0
        var i = 0
        while i + 3 < pa.count {
            let d = abs(Int(pa[i]) - Int(pb[i])) + abs(Int(pa[i + 1]) - Int(pb[i + 1])) + abs(Int(pa[i + 2]) - Int(pb[i + 2]))
            if d > 90 { count += 1 }
            i += 4
        }
        return count
    }
}
