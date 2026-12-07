// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class DesignKitTests: XCTestCase {
    /// Every Android Lucide drawable is in the catalog and draws something: an SVG that parses but renders blank would
    /// still load, so each one is drawn at 48 x 48 and must have ink.
    func testEveryIconInTheCatalogDrawsSomething() throws {
        let drawables = URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("android/core/design/src/main/res/drawable")
        let files = try FileManager.default.contentsOfDirectory(atPath: drawables.path).filter { $0.hasPrefix("ic_lucide_") && $0.hasSuffix(".xml") }
        XCTAssertGreaterThan(files.count, 40)
        for file in files {
            let name = "lucide_" + file.dropFirst("ic_lucide_".count).dropLast(".xml".count)
            let image = try XCTUnwrap(UIImage(named: name), "missing icon \(name): run tools/android_icons_to_assets.py")
            XCTAssertGreaterThan(Self.inkShare(image), 0.01, "\(name) draws almost nothing")
        }
        for name in [FieldIcons.arrowLeft, FieldIcons.chevronDown, FieldIcons.chevronRight, FieldIcons.compass, FieldIcons.crosshair,
                     FieldIcons.layers, FieldIcons.locateFixed, FieldIcons.minus, FieldIcons.moreVertical, FieldIcons.navigation,
                     FieldIcons.plus, FieldIcons.search, FieldIcons.cloudOff, FieldIcons.cloudDownload, FieldIcons.wifiOff,
                     FieldIcons.clipboardList, FieldIcons.x] {
            XCTAssertNotNil(UIImage(named: name), "FieldIcons names an icon that is not in the catalog: \(name)")
        }
    }

    /// The share of a 48 x 48 drawing that is not transparent.
    private static func inkShare(_ image: UIImage) -> Double {
        let side = 48
        var pixels = [UInt8](repeating: 0, count: side * side * 4)
        guard let context = CGContext(data: &pixels, width: side, height: side, bitsPerComponent: 8, bytesPerRow: side * 4,
                                      space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue),
              let cg = image.cgImage else { return 0 }
        context.draw(cg, in: CGRect(x: 0, y: 0, width: side, height: side))
        let opaque = stride(from: 3, to: pixels.count, by: 4).filter { pixels[$0] > 32 }.count
        return Double(opaque) / Double(side * side)
    }

    func testTheMapControlsMoveTheCameraOncePerCommand() {
        let repo = MapViewModel.CameraCommand(kind: .resetNorth)
        let again = MapViewModel.CameraCommand(kind: .resetNorth)
        XCTAssertNotEqual(repo, again, "each press is its own command, so the view acts on it again")
        XCTAssertEqual(MapViewModel.CameraCommand.Kind.center(LatLon(lat: 1, lon: 2)), .center(LatLon(lat: 1, lon: 2)))
    }
}
