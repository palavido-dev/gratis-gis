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
    /// What the app may do with the phone's location, or `.granted` while a receiver's fix is flowing: a receiver
    /// needs no location permission, so the screen should not nag for it.
    @Published private(set) var permission: LocationPermission = .notDetermined
    /// The latest fix since the first hold, nil before it: the external receiver's while it is fresh, else the phone's.
    @Published private(set) var fix: GpsFix?
    /// The external receiver the fix came from, nil when it is the phone's own GPS.
    @Published private(set) var receiver: ReceiverInfo?

    /// An external receiver's fix is used while it is this fresh. Receivers send at 1 to 10 Hz; five seconds without
    /// a fix means the link or the sky is gone, and the phone's own GPS takes over until it returns. Same as Android.
    static let externalStaleMs: Int64 = 5_000

    /// Which fix to report: the receiver's while it is fresh, else the phone's. Pure, so it is tested without a radio.
    static func merge(device: GpsFix?, external: GpsFix?, receiver: ReceiverInfo?, nowElapsedMs: Int64) -> (fix: GpsFix?, receiver: ReceiverInfo?) {
        if let external, let receiver, external.ageMs(nowElapsedMs) <= externalStaleMs { return (external, receiver) }
        return (device, nil)
    }

    private var devicePermission: LocationPermission = .notDetermined
    private var deviceFix: GpsFix?
    private(set) var external: ExternalGnssSource?
    private var externalWatch: AnyCancellable?
    private var staleTimer: Timer?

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

    /// Put an external receiver on top of the phone's GPS. Call once, before anything holds the location.
    func attach(external source: ExternalGnssSource) {
        external = source
        externalWatch = Publishers.CombineLatest(source.$fix, source.$receiver)
            .sink { [weak self] _, _ in
                // The published values change before the properties do: read them after this turn.
                Task { @MainActor in self?.publish() }
            }
        update()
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
        guard devicePermission == .granted else { return false }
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
        if devicePermission == .notDetermined { manager.requestWhenInUseAuthorization() }
    }

    /// A fix from outside the receiver: tests, and anything else that wants the same path.
    func ingest(_ newFix: GpsFix) {
        deviceFix = newFix
        publish()
    }

    /// Work out what the screens see from the phone's state and the receiver's.
    private func publish() {
        let now = GpsFix.nowElapsedMs()
        let m = Self.merge(device: deviceFix, external: external?.fix, receiver: external?.receiver, nowElapsedMs: now)
        if fix != m.fix { fix = m.fix }
        if receiver != m.receiver { receiver = m.receiver }
        let next: LocationPermission = m.receiver != nil ? .granted : devicePermission
        if permission != next { permission = next }
    }

    private func refreshPermission() {
        switch manager.authorizationStatus {
        case .notDetermined: devicePermission = .notDetermined
        case .restricted: devicePermission = .restricted
        case .denied: devicePermission = .denied
        case .authorizedAlways, .authorizedWhenInUse:
            devicePermission = manager.accuracyAuthorization == .reducedAccuracy ? .approximateOnly : .granted
        @unknown default: devicePermission = .denied
        }
        publish()
        update()
    }

    private func update() {
        let wanted = holds > 0 || fastHolds > 0
        manager.desiredAccuracy = fastHolds > 0 ? kCLLocationAccuracyBestForNavigation : kCLLocationAccuracyBest
        // Precise Off still yields (coarse) fixes: the rule judges them, so a point is flagged rather than left unjudged.
        // The receiver runs while anything holds the location, with or without the phone's permission.
        if wanted { external?.start() } else { external?.stop() }
        // A receiver that goes quiet sends nothing to re-judge it by: look again every second.
        if wanted, external != nil, staleTimer == nil {
            // In the common modes, so it keeps running while a list is being scrolled.
            let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
                Task { @MainActor in self?.publish() }
            }
            RunLoop.main.add(timer, forMode: .common)
            staleTimer = timer
        } else if !wanted || external == nil, let t = staleTimer {
            t.invalidate()
            staleTimer = nil
        }
        if wanted, devicePermission == .granted || devicePermission == .approximateOnly {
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
        Task { @MainActor in
            self.deviceFix = next
            self.publish()
        }
    }

    nonisolated func locationManager(_ manager: CLLocationManager, didFailWithError error: Error) {
        // A transient "no position yet" is normal indoors; the last fix stays and ages out on screen.
    }
}
