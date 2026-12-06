// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import Network

/// Whether the device has a route to the network right now. A route is not a promise that the portal answers;
/// the map only uses it to pick between an online and an offline basemap.
@MainActor
final class ConnectivityMonitor: ObservableObject {
    @Published private(set) var online = true

    private let monitor = NWPathMonitor()

    init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let up = path.status == .satisfied
            Task { @MainActor in self?.online = up }
        }
        monitor.start(queue: DispatchQueue(label: "org.gratisgis.field.connectivity"))
    }

    deinit { monitor.cancel() }
}
