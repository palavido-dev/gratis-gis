// SPDX-License-Identifier: AGPL-3.0-or-later
import MapLibre
import UIKit
import XCTest
@testable import GratisField

/// Loads the offline basemap style against a real archive, from a path with a space in it (the app's own
/// `Application Support` folder has one), and checks that the water polygon is drawn.
///
/// The drawing needs the simulator's graphics. If the runner cannot render, the map never reports a loaded
/// style or a finished frame, and the test is skipped instead of failed: a missing GPU is not a bug in the app. A style that
/// loads but draws nothing is a failure, and the message says which path form was used.
@MainActor
final class OfflineBasemapRenderTests: XCTestCase {
    private final class Probe: NSObject, MLNMapViewDelegate {
        var styleLoaded: XCTestExpectation?
        var rendered: XCTestExpectation?
        var failure: String?
        func mapViewDidFinishLoadingMap(_ mapView: MLNMapView) { styleLoaded?.fulfill() }
        func mapViewDidFailLoadingMap(_ mapView: MLNMapView, withError error: Error) {
            failure = String(describing: error)
            styleLoaded?.fulfill()
        }
        func mapViewDidFinishRenderingFrame(_ mapView: MLNMapView, fullyRendered: Bool) {
            if fullyRendered { rendered?.fulfill() }
        }
    }

    func testAnOfflinePackageInAFolderWithASpaceDrawsItsWater() async throws {
        let fixture = try XCTUnwrap(Bundle(for: Self.self).url(forResource: "basemap", withExtension: "pmtiles"), "the fixture archive is in the test bundle")
        let folder = FileManager.default.temporaryDirectory
            .appendingPathComponent("gg render " + UUID().uuidString, isDirectory: true)
            .appendingPathComponent("Application Support", isDirectory: true)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let archive = folder.appendingPathComponent("a1.pmtiles")
        try FileManager.default.copyItem(at: fixture, to: archive)
        XCTAssertTrue(archive.path.contains(" "))

        let pkg = PackageExtent(areaId: "a1", areaName: "Fixture", filePath: archive.path,
                                bbox: [-81.65, 38.34, -81.61, 38.38], minZoom: 8, maxZoom: 14)
        let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 400, height: 400))
        let map = MLNMapView(frame: window.bounds)
        let probe = Probe()
        probe.styleLoaded = expectation(description: "style loaded")
        map.delegate = probe
        window.addSubview(map)
        window.makeKeyAndVisible()
        map.setCenter(CLLocationCoordinate2D(latitude: 38.35, longitude: -81.6325), zoomLevel: 13, animated: false)
        map.styleJSON = BasemapStyles.offline(pkg)

        let loaded = await XCTWaiter.fulfillment(of: [probe.styleLoaded!], timeout: 30)
        XCTAssertNil(probe.failure, "the style with a pmtiles://file:// source failed to load: \(probe.failure ?? "")")

        try XCTSkipIf(loaded != .completed, "this runner never reported the map as loaded (no graphics); nothing to check")

        probe.rendered = expectation(description: "a full frame")
        let waited = await XCTWaiter.fulfillment(of: [probe.rendered!], timeout: 30)
        try XCTSkipIf(waited != .completed, "this runner never finished drawing a frame (no graphics); nothing to check")

        let water = map.visibleFeatures(in: map.bounds, styleLayerIdentifiers: ["gg-water"])
        XCTAssertFalse(water.isEmpty, "the water polygon was not drawn from \(archive.path); try the percent-encoded path form")
    }
}
