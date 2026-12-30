// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Why the last live open failed, when the portal said no. A refusal (403 or 404 on the collection's map or layers) means
/// the collection is not shared with this account's map, not that the connection failed, and the screen says so. Written
/// from the repository and from provisioning, read by the map screen; mirrors Android's `MapRepository.liveOpenRefused`.
final class LiveOpenNote: @unchecked Sendable {
    static let shared = LiveOpenNote()
    private let lock = NSLock()
    private var flag = false

    var refused: Bool {
        get { lock.lock(); defer { lock.unlock() }; return flag }
        set { lock.lock(); defer { lock.unlock() }; flag = newValue }
    }

    /// Notes `error` when it is a refusal (403, or 404), and does nothing for any other failure.
    func note(_ error: Error) {
        guard let portal = error as? PortalError else { return }
        switch portal {
        case .auth(let status, _, _) where status == 403: refused = true
        case .notFound: refused = true
        default: break
        }
    }
}
