// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Where a map the person asked for on their phone stands on the portal. The portal builds the streets map and each
/// imagery map on its own, so the phone waits until every one it asked for is ready. Mirrors Android's
/// `PersonalAreaBuild`.
enum PersonalAreaBuild: Equatable {
    /// Every map is ready to download.
    case ready
    /// At least one map is still being prepared.
    case waiting
    /// The portal no longer lists the area (deleted elsewhere, or tidied away).
    case missing
    /// A map could not be built; the reason is the portal's own words, when it gave any.
    case failed(String?)

    /// `rows` is the area's streets row followed by its imagery rows. A failure only counts while nothing newer is
    /// pending, so a rebuild in progress is waiting. An empty list means the area is gone. With `rebuilding` a ready
    /// file does not count while a newer build is pending, so a refresh downloads the new file and not the old one.
    static func of(_ rows: [OfflineAreaWithPackage], rebuilding: Bool = false) -> PersonalAreaBuild {
        if rows.isEmpty { return .missing }
        var waiting = false
        for row in rows {
            let ready = row.current.map { $0.status == "ready" } ?? false
            if rebuilding && row.pending != nil {
                waiting = true
            } else if ready {
                continue
            } else if row.pending == nil, let failure = row.lastFailure {
                return .failed(failure.error)
            } else {
                waiting = true
            }
        }
        return waiting ? .waiting : .ready
    }

    /// Like `of`, but an imagery map that failed does not stop the rest: the streets map is the first row, and only its
    /// failure fails the download. A failed imagery map is left out (see `failedImagery`) so the maps that are ready
    /// still arrive, and the sheet can say what went wrong with the imagery.
    static func lenient(_ rows: [OfflineAreaWithPackage], rebuilding: Bool = false) -> PersonalAreaBuild {
        if rows.isEmpty { return .missing }
        var waiting = false
        for (index, row) in rows.enumerated() {
            let ready = row.current.map { $0.status == "ready" } ?? false
            if rebuilding && row.pending != nil {
                waiting = true
            } else if ready {
                continue
            } else if row.pending == nil, let failure = row.lastFailure {
                if index == 0 { return .failed(failure.error) }
            } else {
                waiting = true
            }
        }
        return waiting ? .waiting : .ready
    }

    /// The imagery rows (not the first) whose build failed with nothing newer pending, and are not ready.
    static func failedImagery(_ rows: [OfflineAreaWithPackage]) -> [OfflineAreaWithPackage] {
        rows.dropFirst().filter { ($0.current?.status != "ready") && $0.pending == nil && $0.lastFailure != nil }
    }
}

/// How far the portal's build is, for the progress bar. `done` and `total` are tiles over all the area's maps.
struct BuildProgress: Equatable {
    var percent: Int
    var done: Int64 = 0
    var total: Int64 = 0
}

extension PersonalAreaBuild {
    /// Overall progress of the maps in `rows`, or nil when the portal has not said enough to give an honest number (a map
    /// still queued, no tile count yet, or a build that has reported no tiles, as an older portal never does). A finished
    /// map counts as done. The time left is `BuildEta`'s job.
    static func progress(_ rows: [OfflineAreaWithPackage]) -> BuildProgress? {
        var total: Int64 = 0
        var done: Int64 = 0
        for row in rows {
            guard let pkg = row.pending ?? row.current, let count = pkg.tileCount, count > 0 else { return nil }
            total += count
            if pkg.status == "ready" { done += count }
            else if pkg.status == "building", let d = pkg.tilesDone { done += min(max(d, 0), count) }
            else { return nil }
        }
        guard total > 0 else { return nil }
        return BuildProgress(percent: min(max(Int(done * 100 / total), 0), 99), done: done, total: total)
    }
}

/// A rough time left from the rate between polls, measured from the first poll that showed any tiles done, so the wait
/// in the queue does not count as slow building.
struct BuildEta {
    private var baseElapsed: Double?
    private var baseDone: Int64 = 0

    mutating func update(_ p: BuildProgress?, elapsed: Double) -> Int? {
        guard let p, p.done > 0 else { return nil }
        guard let baseElapsed else {
            self.baseElapsed = elapsed
            baseDone = p.done
            return nil
        }
        let tiles = p.done - baseDone
        let seconds = elapsed - baseElapsed
        guard tiles > 0, seconds >= 10 else { return nil }
        return Int(seconds * Double(p.total - p.done) / Double(tiles))
    }
}

/// Why a download of an area chosen on the phone stopped, as a code the screen can put in the person's own language.
/// `detail` is the portal's own words when it gave any (a map it could not build), shown as it is. `recordsSaved` is
/// set once the records had arrived, so the screen can say they are on the phone even though the map is not.
struct DownloadFailure: Error, Equatable {
    enum Code: Equatable { case notConnected, areaGone, mapNotReady, mapFailed }
    var code: Code
    var detail: String?
    var recordsSaved = false

    func withRecordsSaved() -> DownloadFailure { DownloadFailure(code: code, detail: detail, recordsSaved: true) }
}

/// Run `block`, trying again after a pause when it throws, up to `attempts` times in all. A long build on a weak
/// signal is the normal case, so one dropped request must not end the wait. Cancellation is never retried.
func retrying<T>(attempts: Int = 4, firstPauseNanos: UInt64 = 2_000_000_000, _ block: () async throws -> T) async throws -> T {
    var pause = firstPauseNanos
    var last: Error = DownloadFailure(code: .notConnected)
    for attempt in 0..<attempts {
        do {
            return try await block()
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            last = error
            if attempt < attempts - 1 {
                try await Task.sleep(nanoseconds: pause)
                pause *= 2
            }
        }
    }
    throw last
}
