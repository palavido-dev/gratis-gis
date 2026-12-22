// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import CoreLocation
import Foundation

/// What the app may do with the device location right now.
enum LocationPermission: Equatable {
    case notDetermined
    case denied
    /// Restricted by the device (parental controls, a profile): the person cannot change it in the app.
    case restricted
    /// The person chose "Precise: Off". Nothing better than a few kilometres can be read until they allow it.
    case approximateOnly
    case granted
}

/// What capture needs from the receiver: whether it may read, the latest fix, and every new one. The service is
/// the one real source; tests use a fake.
@MainActor
protocol FixSource: AnyObject {
    var permission: LocationPermission { get }
    var fix: GpsFix? { get }
    var fixes: AnyPublisher<GpsFix?, Never> { get }
}

/// Keeps location updates running with the screen locked while a track is streamed. Mirrors Android's
/// `StreamKeepAlive`.
@MainActor
protocol StreamKeepAlive: AnyObject {
    /// False when it could not start (no precise location), so streaming will stop with the screen lock.
    func startKeepAlive() -> Bool
    func stopKeepAlive()
}

/// A claim on the receiver. The service watches while at least one is held; release it when the screen goes.
@MainActor
final class LocationHold {
    private var onRelease: (() -> Void)?
    init(onRelease: @escaping () -> Void) { self.onRelease = onRelease }
    func release() {
        onRelease?()
        onRelease = nil
    }
}

/// The device position, foreground only (the app reads nothing between the first `hold()` and the last
/// `release()`). The one thing that touches CoreLocation; tests drive `ingest(_:)` instead. Mirrors Android's
/// `LocationSource`.
@MainActor
final class LocationService: NSObject, ObservableObject, CLLocationManagerDelegate, FixSource, StreamKeepAlive {
    @Published private(set) var permission: LocationPermission = .notDetermined
    /// The latest fix since the first hold, nil before it.
    @Published private(set) var fix: GpsFix?

    var fixes: AnyPublisher<GpsFix?, Never> { $fix.eraseToAnyPublisher() }

    private let manager: CLLocationManager
    private var holds = 0
    private var fastHolds = 0
    private var watching = false
    private var keepAliveOwners = Set<String>()

    override init() {
        manager = CLLocationManager()
        super.init()
        manager.delegate = self
        manager.activityType = .other
        // An average or a track must not stall while the person stands still.
        manager.pausesLocationUpdatesAutomatically = false
        manager.distanceFilter = kCLDistanceFilterNone
        manager.desiredAccuracy = kCLLocationAccuracyBest
        refreshPermission()
    }

    /// Start watching until the returned hold is released.
    func hold() -> LocationHold {
        holds += 1
        update()
        return LocationHold { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                self.holds = max(0, self.holds - 1)
                self.update()
            }
        }
    }

    /// Ask for the fastest, most precise updates until released. Placing a feature, moving a vertex and the
    /// diagnostics ask for it; the map sitting idle does not.
    func requestFastUpdates() -> LocationHold {
        fastHolds += 1
        update()
        return LocationHold { [weak self] in
            Task { @MainActor in
                guard let self else { return }
                self.fastHolds = max(0, self.fastHolds - 1)
                self.update()
            }
        }
    }

    /// Keep reading the position with the screen locked (the blue status pill shows while it does). Only with
    /// precise location: a coarse position is no use on a walked line. Needs the `location` background mode.
    func startKeepAlive() -> Bool { startKeepAlive(owner: "stream") }

    func stopKeepAlive() { stopKeepAlive(owner: "stream") }

    /// Background reading is on while anyone owns it: a streamed line and the track log can run together, and the
    /// first to finish does not switch it off under the other.
    func startKeepAlive(owner: String) -> Bool {
        guard permission == .granted else { return false }
        keepAliveOwners.insert(owner)
        manager.allowsBackgroundLocationUpdates = true
        manager.showsBackgroundLocationIndicator = true
        return true
    }

    func stopKeepAlive(owner: String) {
        keepAliveOwners.remove(owner)
        guard keepAliveOwners.isEmpty else { return }
        manager.allowsBackgroundLocationUpdates = false
        manager.showsBackgroundLocationIndicator = false
    }

    /// Show the system prompt (once; after an answer the person changes it in Settings).
    func requestPermission() {
        if permission == .notDetermined { manager.requestWhenInUseAuthorization() }
    }

    /// A fix from outside the receiver: tests, and anything else that wants the same path.
    func ingest(_ newFix: GpsFix) { fix = newFix }

    private func refreshPermission() {
        switch manager.authorizationStatus {
        case .notDetermined: permission = .notDetermined
        case .restricted: permission = .restricted
        case .denied: permission = .denied
        case .authorizedAlways, .authorizedWhenInUse:
            permission = manager.accuracyAuthorization == .reducedAccuracy ? .approximateOnly : .granted
        @unknown default: permission = .denied
        }
        update()
    }

    private func update() {
        let wanted = holds > 0 || fastHolds > 0
        manager.desiredAccuracy = fastHolds > 0 ? kCLLocationAccuracyBestForNavigation : kCLLocationAccuracyBest
        // Precise Off still yields (coarse) fixes: the rule judges them, so a point is flagged rather than left unjudged.
        if wanted, permission == .granted || permission == .approximateOnly {
            if !watching {
                manager.startUpdatingLocation()
                watching = true
            }
        } else if watching {
            manager.stopUpdatingLocation()
            watching = false
        }
    }

    // MARK: CLLocationManagerDelegate (called on the main thread: the manager was created there)

    nonisolated func locationManagerDidChangeAuthorization(_ manager: CLLocationManager) {
        Task { @MainActor in self.refreshPermission() }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didUpdateLocations locations: [CLLocation]) {
        guard let last = locations.last(where: { $0.horizontalAccuracy >= 0 }), let next = GpsFix(last) else { return }
        Task { @MainActor in self.fix = next }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        // A transient "no position yet" is normal indoors; the last fix stays and ages out on screen.
    }
}
