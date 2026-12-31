// SPDX-License-Identifier: AGPL-3.0-or-later
import CoreLocation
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
        drawVertices(count: 3, liveLocation: false, pause: 2.5, within: 3)
    }

    /// The phone's conditions: a position arriving every second (so the top bar and the map are told to update all the time),
    /// ten vertices, five seconds between them. A late vertex shows as a wait longer than three seconds.
    func testVerticesAreDrawnWhileTheLocationKeepsMoving() {
        drawVertices(count: 10, liveLocation: true, pause: 5, within: 3)
    }

    private func drawVertices(count: Int, liveLocation: Bool, pause: TimeInterval, within limit: TimeInterval) {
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
        var fixes = 0
        // Waits, and while it waits sends the simulator a new position every second (a barely moving walker, 0.2 m a second, so the position dot stays put but the app is told every second).
        func idle(_ seconds: TimeInterval) {
            let end = Date().addingTimeInterval(seconds)
            while Date() < end {
                if liveLocation {
                    fixes += 1
                    if #available(iOS 16.4, *) {
                        XCUIDevice.shared.location = XCUILocation(location: CLLocation(latitude: 39.7392 + Double(fixes) * 0.000002, longitude: -104.9903 + Double(fixes) * 0.000001))
                    }
                }
                Thread.sleep(forTimeInterval: liveLocation ? 1 : min(0.25, seconds))
            }
        }
        idle(2)
        // Where the vertex lands: the crosshair, in the middle of the map between the status lines above and the placing bar
        // below (the shots of the first run put it about 60 points below that middle). Only this square is compared, so the
        // Vertices count, the buttons and the position text cannot make a missing vertex look drawn.
        let window = app.windows.firstMatch.frame
        let status = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Vertices'")).firstMatch
        let top = status.exists ? status.frame.maxY : window.height * 0.1
        let bottom = add.frame.minY - 53
        let middle = (top + bottom) / 2
        let region = CGRect(x: window.midX - 60, y: middle - 100, width: 120, height: 200)
        let tapArea = CGRect(x: 0, y: top, width: window.width * 0.8, height: bottom - top)
        var worst = 0.0
        for n in 1...count {
            if n > 1 {
                // A tap on the map brings that spot under the cross (a camera move). Let it settle, so the map stands still again
                // and the new vertex is a different spot than the last.
                let x = tapArea.width * (0.2 + 0.6 * Double((n * 7) % 10) / 10)
                let y = tapArea.minY + tapArea.height * (0.25 + 0.5 * Double((n * 3) % 10) / 10)
                app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: y)).tap()
                idle(pause)
            }
            logMarker("vertex \(n): before the tap")
            let before = XCUIScreen.main.screenshot()
            let tapStart = Date()
            add.tap()
            let tapped = Date()
            logMarker("vertex \(n): tapped")
            // The pixels below can change for other reasons, so this is what is asserted: the app must hand the new vertex to the map
            // at once. (Dec 30: the first screen update to see a new vertex came about four seconds after the tap, on a map that
            // stood still, until something else, such as moving the map, made the screen update.)
            let handed = secondsUntilAppLogs("sketch: source shape set", since: tapStart, timeout: 8)
            logMarker("vertex \(n): the map was given the vertex \(handed.map { "\(Int($0 * 1000)) ms" } ?? "never") after the tap began (the tap itself took \(Int(tapped.timeIntervalSince(tapStart) * 1000)) ms)")
            XCTAssertNotNil(handed, "vertex \(n): the map was never given the new vertex")
            // The tap call returns when the app is idle, so the update belongs inside it; a second after it is already late.
            XCTAssertLessThan(handed ?? 99, tapped.timeIntervalSince(tapStart) + 1.0, "vertex \(n): the map was given the new vertex \(handed ?? 99) s after the tap began, \(tapped.timeIntervalSince(tapStart)) s of it the tap itself")
            var changed = 0
            var seconds = 0.0
            while seconds < 8 && changed < Self.enoughPixels {
                if liveLocation { idle(1) } else { Thread.sleep(forTimeInterval: 0.25) }
                seconds = Date().timeIntervalSince(tapped)
                changed = Self.changedPixels(before, XCUIScreen.main.screenshot(), in: region)
            }
            worst = max(worst, seconds)
            shot("vertex-\(n)-after-\(Int(seconds * 1000))ms")
            logMarker("vertex \(n): \(changed) map pixels changed after \(Int(seconds * 1000)) ms")
            XCTAssertGreaterThanOrEqual(changed, Self.enoughPixels,
                "vertex \(n): the map did not draw the new vertex within 8 s of Add vertex (\(changed) pixels changed)")
        }
        note("vertices: \(count) added, slowest drawn \(Int(worst * 1000)) ms after Add vertex (live location: \(liveLocation))")
        XCTAssertLessThanOrEqual(worst, limit + (liveLocation ? 1 : 0), "a vertex took \(worst) s to be drawn, over \(limit) s")
    }

    /// A dot with its ring is about 20 points across, which is over a thousand pixels at three times; a fraction of that is plenty.
    private static let enoughPixels = 300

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
