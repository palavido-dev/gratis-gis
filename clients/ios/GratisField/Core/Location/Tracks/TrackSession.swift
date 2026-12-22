// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Where a recording is saved. The app implements it over the device database; tests over a list.
protocol TrackStore {
    func begin(id: String, name: String, startedAt: String) async throws
    func addPoint(trackId: String, point: TrackPoint) async throws
    func progress(trackId: String, pointCount: Int, distanceM: Double) async throws
    func finish(trackId: String, endedAt: String, pointCount: Int, distanceM: Double) async throws
}

/// One recording: fixes in, kept points out to the store. The clock and the id come from the caller so the session is
/// deterministic. Mirrors Android's `TrackSession`.
final class TrackSession {
    let id: String
    private let store: TrackStore
    private var recorder: TrackRecorder
    /// The word a track's default name starts with (translated by the caller; the name is stored as it was made).
    private let namePrefix: String

    init(id: String, store: TrackStore, policy: TrackPolicy = TrackPolicy(), namePrefix: String = "Track") {
        self.id = id
        self.store = store
        recorder = TrackRecorder(policy: policy)
        self.namePrefix = namePrefix
    }

    var progress: TrackProgress { TrackProgress(pointCount: recorder.pointCount, distanceM: recorder.distanceM) }

    func start(startedAtMs: Int64) async throws {
        try await store.begin(id: id, name: Self.defaultName(startedAtMs, prefix: namePrefix), startedAt: Self.iso(startedAtMs))
    }

    /// Offer a fix; true when it became a track point. `external` marks a receiver's fix.
    func onFix(_ fix: GpsFix, external: Bool) async throws -> Bool {
        let point = TrackPoint(lat: fix.lat, lon: fix.lon, altitudeM: fix.altitudeM, accuracyM: fix.accuracyM,
                               speedMps: fix.speedMps, fixAtMs: fix.fixAtMs, source: external ? "external" : "device")
        guard recorder.offer(point) else { return false }
        try await store.addPoint(trackId: id, point: point)
        try await store.progress(trackId: id, pointCount: recorder.pointCount, distanceM: recorder.distanceM)
        return true
    }

    /// End the recording at `endedAtMs`.
    func finish(endedAtMs: Int64) async throws {
        try await store.finish(trackId: id, endedAt: Self.iso(endedAtMs), pointCount: recorder.pointCount, distanceM: recorder.distanceM)
    }

    /// "Track 2026-12-21 23:56 UTC".
    static func defaultName(_ startedAtMs: Int64, prefix: String = "Track") -> String {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyy-MM-dd HH:mm"
        return "\(prefix) " + f.string(from: Date(timeIntervalSince1970: Double(startedAtMs) / 1000)) + " UTC"
    }

    static func iso(_ ms: Int64) -> String { GpxWriter.instant(ms) }
}
