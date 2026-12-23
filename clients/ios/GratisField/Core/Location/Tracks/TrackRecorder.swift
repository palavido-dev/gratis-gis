// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One recorded position. `source` is `device` or `external`. Mirrors Android's `TrackPoint`.
struct TrackPoint: Equatable {
    var lat: Double
    var lon: Double
    var altitudeM: Double?
    var accuracyM: Double?
    var speedMps: Double?
    var fixAtMs: Int64
    var source: String
}

/// What makes a fix worth keeping in a track. The same numbers as Android's `TrackPolicy`.
struct TrackPolicy: Equatable {
    /// Keep a point once the position has moved this far from the last kept one.
    var minDistanceM: Double = 3.0
    /// Keep a point at least this often even when standing still, so the track shows a pause.
    var heartbeatMs: Int64 = 30_000
    /// A fix looser than this is a poor fix, not a position on the route.
    var maxAccuracyM: Double = 50.0
}

/// What the Location screen shows while recording.
struct TrackProgress: Equatable {
    var pointCount = 0
    var distanceM = 0.0
}

enum Geo {
    private static let earthRadiusM = 6_371_008.8

    /// Great-circle distance in metres (haversine).
    static func distanceM(_ lat1: Double, _ lon1: Double, _ lat2: Double, _ lon2: Double) -> Double {
        let p1 = lat1 * .pi / 180
        let p2 = lat2 * .pi / 180
        let dp = p2 - p1
        let dl = (lon2 - lon1) * .pi / 180
        let a = pow(sin(dp / 2), 2) + cos(p1) * cos(p2) * pow(sin(dl / 2), 2)
        return 2 * earthRadiusM * asin(min(1, max(0, a)).squareRoot())
    }
}

/// Decides which fixes join a track and keeps its running totals. Pure: no clock, no storage, so the rules are tested
/// on recorded logs. Distance is summed only over moves of at least `minDistanceM`, so a receiver jittering by a
/// metre while you stand still does not walk you a kilometre. Mirrors Android's `TrackRecorder`.
struct TrackRecorder {
    private(set) var pointCount = 0
    private(set) var distanceM = 0.0
    private var last: TrackPoint?
    private let policy: TrackPolicy

    init(policy: TrackPolicy = TrackPolicy()) { self.policy = policy }

    /// Resume a track already in storage, so the totals carry on from it.
    mutating func resume(pointCount: Int, distanceM: Double, last: TrackPoint?) {
        self.pointCount = pointCount
        self.distanceM = distanceM
        self.last = last
    }

    /// True when `p` was kept (the caller stores it).
    mutating func offer(_ p: TrackPoint) -> Bool {
        if let acc = p.accuracyM, acc > policy.maxAccuracyM { return false }
        guard let prev = last else {
            last = p
            pointCount = 1
            return true
        }
        // A fix older than the last kept one is a replay or a clock step.
        if p.fixAtMs <= prev.fixAtMs { return false }
        let moved = Geo.distanceM(prev.lat, prev.lon, p.lat, p.lon)
        let elapsed = p.fixAtMs - prev.fixAtMs
        if moved >= policy.minDistanceM {
            distanceM += moved
            return accept(p)
        }
        if elapsed >= policy.heartbeatMs { return accept(p) }
        return false
    }

    private mutating func accept(_ p: TrackPoint) -> Bool {
        last = p
        pointCount += 1
        return true
    }
}
