// SPDX-License-Identifier: AGPL-3.0-or-later
import XCTest
@testable import GratisField

final class DesignKitTests: XCTestCase {
    /// Every icon the app names is in the catalog, drawn from the Android vector drawables.
    func testEveryNamedIconIsInTheAssetCatalog() {
        let names = [FieldIcons.arrowLeft, FieldIcons.chevronDown, FieldIcons.chevronRight, FieldIcons.compass, FieldIcons.crosshair,
                     FieldIcons.layers, FieldIcons.locateFixed, FieldIcons.minus, FieldIcons.moreVertical, FieldIcons.navigation,
                     FieldIcons.plus, FieldIcons.search, FieldIcons.cloudOff, FieldIcons.cloudDownload, FieldIcons.wifiOff,
                     FieldIcons.clipboardList, FieldIcons.x]
        for name in names {
            XCTAssertNotNil(UIImage(named: name), "missing icon \(name): run tools/android_icons_to_assets.py")
        }
    }

    func testTheMapControlsMoveTheCameraOncePerCommand() {
        let repo = MapViewModel.CameraCommand(kind: .resetNorth)
        let again = MapViewModel.CameraCommand(kind: .resetNorth)
        XCTAssertNotEqual(repo, again, "each press is its own command, so the view acts on it again")
        XCTAssertEqual(MapViewModel.CameraCommand.Kind.center(LatLon(lat: 1, lon: 2)), .center(LatLon(lat: 1, lon: 2)))
    }
}
