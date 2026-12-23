// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A tap on the map while a trace is on: where, and how far from it a pipe may be (more when zoomed out).
struct NetworkTap: Equatable {
    let lat: Double
    let lon: Double
    let reachMetres: Double

    /// A tap finds a pipe within this many points of the finger, but never closer than 15 m nor farther than 250 m.
    static let reachPoints = 40.0
    static let minReachMetres = 15.0
    static let maxReachMetres = 250.0

    static func reach(metresPerPoint: Double) -> Double {
        min(maxReachMetres, max(minReachMetres, metresPerPoint * reachPoints))
    }
}
