// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Averages a run of fixes into one position, for a point that should be better than a single fix. Mirrors
/// Android's `FixAverager`.
///
/// The mean is of latitude and longitude, which is exact enough over the few metres a person stands still. The
/// accuracy it reports is the mean of the fixes' own accuracies, never the smaller figure that averaging in
/// theory earns: independent errors do not apply to a receiver whose errors drift together, so claiming the
/// better number would overstate the position. With a limit set, a fix with no accuracy is left out too.
struct FixAverager {
    static let defaultTarget = 10
    static let defaultRejectOverM = 5.0

    /// How many fixes make a full average.
    let target: Int
    /// Fixes with a worse accuracy than this are left out; nil keeps all.
    let rejectOverM: Double?

    private(set) var size = 0
    /// Fixes turned away for being too inaccurate.
    private(set) var rejected = 0
    private var sumLat = 0.0
    private var sumLon = 0.0
    private var sumAccuracy = 0.0
    private var accuracyCount = 0
    private var sumAltitude = 0.0
    private var altitudeCount = 0
    private var lastKey: Int64?
    private var latest: GpsFix?

    init(target: Int = FixAverager.defaultTarget, rejectOverM: Double? = FixAverager.defaultRejectOverM) {
        self.target = target
        self.rejectOverM = rejectOverM
    }

    var complete: Bool { size >= target }

    /// Offer a fix. Returns whether it was counted. The same fix twice (same monotonic time) counts once, since
    /// the platform may hand back the last fix again.
    @discardableResult
    mutating func add(_ fix: GpsFix) -> Bool {
        if fix.elapsedMs == lastKey { return false }
        lastKey = fix.elapsedMs
        let acc = fix.accuracyM
        // With a limit set, a fix that does not say how good it is cannot pass it.
        if let limit = rejectOverM, acc == nil || acc! > limit {
            rejected += 1
            return false
        }
        size += 1
        sumLat += fix.lat
        sumLon += fix.lon
        if let acc {
            sumAccuracy += acc
            accuracyCount += 1
        }
        if let alt = fix.altitudeM {
            sumAltitude += alt
            altitudeCount += 1
        }
        latest = fix
        return true
    }

    /// The running mean accuracy in metres, nil until a fix with one is counted.
    var accuracyM: Double? { accuracyCount == 0 ? nil : sumAccuracy / Double(accuracyCount) }

    /// The averaged position as a fix (timed like the latest counted fix), or nil with none counted.
    func result() -> GpsFix? {
        guard var out = latest, size > 0 else { return nil }
        out.lat = sumLat / Double(size)
        out.lon = sumLon / Double(size)
        out.accuracyM = accuracyM
        out.altitudeM = altitudeCount == 0 ? nil : sumAltitude / Double(altitudeCount)
        return out
    }
}
