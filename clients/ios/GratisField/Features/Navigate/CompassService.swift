// SPDX-License-Identifier: AGPL-3.0-or-later
import CoreLocation
import Foundation
import OSLog
import UIKit

/// The phone's compass as degrees clockwise from true north, read only while someone is steering by it. The true
/// heading needs the location service running, which it is while the map is on screen. Android reads the rotation
/// vector and adds the magnetic declination; CoreLocation does both.
@MainActor
final class CompassService: NSObject, ObservableObject, CLLocationManagerDelegate {
    @Published private(set) var degrees: Double?
    /// The compass swung around while the person stood still (see `Navigation.compassUnsteady`).
    @Published private(set) var unsteady = false
    /// There is no compass on this phone.
    var available: Bool { CLLocationManager.headingAvailable() }

    /// The last reading was the true (not magnetic) heading. The true one needs this manager to hold a location.
    @Published private(set) var usingTrueHeading = false

    private let manager = CLLocationManager()
    private let log = Logger(subsystem: "org.gratisgis.field", category: "compass")
    private var samples: [Double] = []
    private var running = false

    override init() {
        super.init()
        manager.delegate = self
        manager.headingFilter = 2
    }

    func start() {
        guard !running, CLLocationManager.headingAvailable() else { return }
        running = true
        applyOrientation()
        // True north needs a position to work the declination from. A coarse, cheap one is enough, and it is stopped again
        // with the compass; the map's own location service is what the distance runs on.
        manager.desiredAccuracy = kCLLocationAccuracyKilometer
        manager.startUpdatingLocation()
        manager.startUpdatingHeading()
    }

    func stop() {
        guard running else { return }
        running = false
        manager.stopUpdatingHeading()
        manager.stopUpdatingLocation()
    }

    /// The heading is measured against the way the screen is turned, so the arrow is right in landscape too. The screen's
    /// landscape-left is the device's landscape-right, and the other way round (UIKit and CoreLocation name them oppositely).
    nonisolated static func deviceOrientation(for interface: UIInterfaceOrientation) -> CLDeviceOrientation {
        switch interface {
        case .portraitUpsideDown: return .portraitUpsideDown
        case .landscapeLeft: return .landscapeRight
        case .landscapeRight: return .landscapeLeft
        default: return .portrait
        }
    }

    private func applyOrientation() {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        guard let interface = scene?.interfaceOrientation, interface != .unknown else { return }
        let wanted = Self.deviceOrientation(for: interface)
        if manager.headingOrientation != wanted { manager.headingOrientation = wanted }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateHeading newHeading: CLHeading) {
        // A negative true heading means it is not known yet; the magnetic one is then the best there is.
        let isTrue = newHeading.trueHeading >= 0
        let value = isTrue ? newHeading.trueHeading : newHeading.magneticHeading
        Task { @MainActor in self.take(value, isTrue: isTrue) }
    }

    nonisolated func locationManagerShouldDisplayHeadingCalibration(_ manager: CLLocationManager) -> Bool { false }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {}

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {}

    private func take(_ value: Double, isTrue: Bool) {
        guard value >= 0 else { return }
        applyOrientation()
        if isTrue != usingTrueHeading {
            usingTrueHeading = isTrue
            log.info("compass reads \(isTrue ? "true" : "magnetic", privacy: .public) north")
        }
        degrees = Navigation.normalize(value)
        samples.append(value)
        if samples.count > 20 { samples.removeFirst(samples.count - 20) }
        unsteady = Navigation.compassUnsteady(samples)
    }
}
