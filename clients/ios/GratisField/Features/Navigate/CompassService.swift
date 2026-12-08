// SPDX-License-Identifier: AGPL-3.0-or-later
import CoreLocation
import Foundation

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

    private let manager = CLLocationManager()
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
        manager.startUpdatingHeading()
    }

    func stop() {
        guard running else { return }
        running = false
        manager.stopUpdatingHeading()
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateHeading newHeading: CLHeading) {
        // A negative true heading means it is not known yet; the magnetic one is then the best there is.
        let value = newHeading.trueHeading >= 0 ? newHeading.trueHeading : newHeading.magneticHeading
        Task { @MainActor in self.take(value) }
    }

    nonisolated func locationManagerShouldDisplayHeadingCalibration(_ manager: CLLocationManager) -> Bool { false }

    private func take(_ value: Double) {
        guard value >= 0 else { return }
        degrees = Navigation.normalize(value)
        samples.append(value)
        if samples.count > 20 { samples.removeFirst(samples.count - 20) }
        unsteady = Navigation.compassUnsteady(samples)
    }
}
