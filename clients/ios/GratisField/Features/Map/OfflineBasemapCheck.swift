// SPDX-License-Identifier: AGPL-3.0-or-later
import MapLibre
import UIKit

/// Proves on a real device that an offline package draws. It copies the tiny fixture archive into the app's
/// own Application Support folder (the same kind of path real packages live at, with a space in it on
/// some systems), loads the offline style against it in a map that is mounted but nearly invisible, and
/// reports whether the water polygon was drawn. GitHub's macOS runners cannot render a map, so this is the
/// one place the `pmtiles://file://` path form gets proven.
@MainActor
final class OfflineBasemapCheck: NSObject, MLNMapViewDelegate {
    enum Outcome: Equatable {
        case drawn
        case failed(String)
    }

    private var map: MLNMapView?
    private var continuation: CheckedContinuation<Outcome, Never>?
    private var styleLoaded = false

    static func run() async -> Outcome {
        let check = OfflineBasemapCheck()
        return await check.perform()
    }

    private func perform() async -> Outcome {
        guard let fixture = Bundle.main.url(forResource: "basemap", withExtension: "pmtiles") else {
            return .failed("The test archive is missing from the app.")
        }
        let archive: URL
        do {
            let dir = try FieldDatabase.supportDirectory().appendingPathComponent("check", isDirectory: true)
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            archive = dir.appendingPathComponent("check.pmtiles")
            if FileManager.default.fileExists(atPath: archive.path) { try FileManager.default.removeItem(at: archive) }
            try FileManager.default.copyItem(at: fixture, to: archive)
        } catch {
            return .failed("Could not copy the test archive: \(error.localizedDescription)")
        }
        defer { try? FileManager.default.removeItem(at: archive) }

        guard let host = Self.hostView() else { return .failed("No screen to draw on.") }
        let pkg = PackageExtent(areaId: "check", areaName: "Check", filePath: archive.path,
                                bbox: [-81.65, 38.34, -81.61, 38.38], minZoom: 8, maxZoom: 14)
        let map = MLNMapView(frame: CGRect(x: 0, y: 0, width: 256, height: 256))
        map.alpha = 0.02
        map.isUserInteractionEnabled = false
        map.delegate = self
        host.addSubview(map)
        self.map = map
        map.setCenter(CLLocationCoordinate2D(latitude: 38.35, longitude: -81.6325), zoomLevel: 13, animated: false)
        map.styleJSON = BasemapStyles.offline(pkg)

        let outcome: Outcome = await withCheckedContinuation { cont in
            self.continuation = cont
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 20_000_000_000)
                self.finish(.failed("Nothing was drawn within 20 seconds (path: \(archive.path))."))
            }
        }
        map.removeFromSuperview()
        self.map = nil
        return outcome
    }

    private func finish(_ outcome: Outcome) {
        guard let cont = continuation else { return }
        continuation = nil
        cont.resume(returning: outcome)
    }

    private static func hostView() -> UIView? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let window = scenes.flatMap(\.windows).first { $0.isKeyWindow } ?? scenes.flatMap(\.windows).first
        return window?.rootViewController?.view ?? window
    }

    func mapViewDidFinishLoadingMap(_ mapView: MLNMapView) { styleLoaded = true }

    func mapViewDidFailLoadingMap(_ mapView: MLNMapView, withError error: Error) {
        finish(.failed("The style failed to load: \(error.localizedDescription)"))
    }

    func mapViewDidFinishRenderingFrame(_ mapView: MLNMapView, fullyRendered: Bool) {
        guard fullyRendered, styleLoaded else { return }
        let water = mapView.visibleFeatures(in: mapView.bounds, styleLayerIdentifiers: ["gg-water"])
        finish(water.isEmpty ? .failed("The map drew, but no water polygon came from the archive.") : .drawn)
    }
}
