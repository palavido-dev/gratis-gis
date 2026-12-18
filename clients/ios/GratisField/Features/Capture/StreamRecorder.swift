// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// When streaming capture drops a vertex. Distance and time both apply when both are set: whichever comes first.
/// Mirrors Android's `StreamPolicy`.
struct StreamPolicy: Equatable {
    static let defaultDistanceM = 3.0
    /// With no collection requirement, a fix this loose is not a position on a walked line.
    static let fallbackMaxAccuracyM = 25.0

    /// Drop a vertex once the position is this far from the last vertex. Nil turns the distance rule off.
    var distanceM: Double? = StreamPolicy.defaultDistanceM
    /// Drop a vertex at least this often. Nil (the default) turns the time rule off.
    var intervalMs: Int64?
    /// A fix looser than this is skipped and counted. Nil means no limit.
    var maxAccuracyM: Double? = StreamPolicy.fallbackMaxAccuracyM
}

/// What streaming does with one fix.
enum StreamVerdict: Equatable { case keep, skipAccuracy, skip }

/// Decides which fixes become vertices while streaming. Pure: no clock and no storage. Distance is measured from
/// the last vertex whoever placed it, so a vertex put by hand while paused restarts the spacing from there.
struct StreamRecorder {
    /// Settable so a spacing change applies to the next fix, even mid-stream.
    var policy: StreamPolicy
    private var lastElapsedMs: Int64?

    init(_ policy: StreamPolicy) { self.policy = policy }

    mutating func offer(_ fix: GpsFix, last: LatLon?) -> StreamVerdict {
        if let limit = policy.maxAccuracyM, fix.accuracyM == nil || fix.accuracyM! > limit { return .skipAccuracy }
        let prevAt = lastElapsedMs
        guard let last else {
            lastElapsedMs = fix.elapsedMs
            return .keep
        }
        if let prevAt, fix.elapsedMs <= prevAt { return .skip }
        let moved = Measure.lengthMetres([last, LatLon(lat: fix.lat, lon: fix.lon)])
        let byDistance = policy.distanceM.map { moved >= $0 } ?? false
        var byTime = false
        if let interval = policy.intervalMs, let prevAt { byTime = fix.elapsedMs - prevAt >= interval && moved > 0 }
        // A policy with neither rule still must not flood: fall back to the default spacing.
        let fallback = policy.distanceM == nil && policy.intervalMs == nil && moved >= StreamPolicy.defaultDistanceM
        if byDistance || byTime || fallback {
            lastElapsedMs = fix.elapsedMs
            return .keep
        }
        return .skip
    }
}

/// Thinning for a streamed path: drops vertices that sit within a tolerance of the line between their neighbours.
enum Thin {
    /// Douglas-Peucker over `vertices`. The ends and every index in `keep` (vertices placed by hand) always survive.
    /// `toleranceM` is a flat-earth distance, fine at field scale. Returns the indexes that survive, in order.
    static func simplify(_ vertices: [LatLon], toleranceM: Double, keep: Set<Int> = []) -> [Int] {
        let n = vertices.count
        if n <= 2 { return Array(vertices.indices) }
        let lat0 = vertices.map(\.lat).reduce(0, +) / Double(n) * .pi / 180
        let mPerDegLat = 111_320.0
        let mPerDegLon = 111_320.0 * cos(lat0)
        let xs = vertices.map { $0.lon * mPerDegLon }
        let ys = vertices.map { $0.lat * mPerDegLat }
        var marked = [Bool](repeating: false, count: n)
        marked[0] = true
        marked[n - 1] = true
        for k in keep where k >= 0 && k < n { marked[k] = true }

        func dist(_ i: Int, _ a: Int, _ b: Int) -> Double {
            let dx = xs[b] - xs[a]
            let dy = ys[b] - ys[a]
            let len2 = dx * dx + dy * dy
            if len2 == 0 {
                let ex = xs[i] - xs[a]
                let ey = ys[i] - ys[a]
                return (ex * ex + ey * ey).squareRoot()
            }
            return abs(dy * (xs[i] - xs[a]) - dx * (ys[i] - ys[a])) / len2.squareRoot()
        }

        // Segments between marked vertices, simplified independently, iteratively.
        var stack: [(Int, Int)] = []
        var start = 0
        for i in 1..<n where marked[i] {
            stack.append((start, i))
            start = i
        }
        while let (a, b) = stack.popLast() {
            if b - a < 2 { continue }
            var far = -1
            var farD = toleranceM
            for i in (a + 1)..<b {
                let d = dist(i, a, b)
                if d > farD {
                    farD = d
                    far = i
                }
            }
            if far >= 0 {
                marked[far] = true
                stack.append((a, far))
                stack.append((far, b))
            }
        }
        return marked.indices.filter { marked[$0] }
    }
}
