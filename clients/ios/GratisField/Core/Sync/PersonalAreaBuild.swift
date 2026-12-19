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
}

/// How far the portal's build is, for the progress bar.
struct BuildProgress: Equatable {
    var percent: Int
    var etaSeconds: Int?
}

extension PersonalAreaBuild {
    /// Overall progress of the maps in `rows`, or nil when the portal has not said enough to give an honest number (a map still
    /// queued, or no tile count yet). A finished map counts as done. `elapsed` is how long we have waited, for a rough time left.
    static func progress(_ rows: [OfflineAreaWithPackage], elapsed: Double) -> BuildProgress? {
        var total: Int64 = 0
        var done: Int64 = 0
        for row in rows {
            guard let pkg = row.pending ?? row.current, let count = pkg.tileCount, count > 0 else { return nil }
            total += count
            if pkg.status == "ready" { done += count }
            else if pkg.status == "building" { done += min(max(pkg.tilesDone ?? 0, 0), count) }
            else { return nil }
        }
        guard total > 0 else { return nil }
        let percent = min(max(Int(done * 100 / total), 0), 99)
        var eta: Int?
        if elapsed >= 10, done > 0, percent >= 3 { eta = Int(elapsed * Double(total - done) / Double(done)) }
        return BuildProgress(percent: percent, etaSeconds: eta)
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
