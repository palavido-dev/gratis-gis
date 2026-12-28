// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import Foundation

/// What a walk is doing, for the draw screen.
struct WalkState: Equatable {
    /// The question being walked, or nil when no walk is running.
    var key: String?
    /// Fixes skipped because they were looser than the accuracy the collection asks for.
    var skipped = 0
    /// The accuracy fixes must meet, in metres.
    var requiredM = StreamPolicy.fallbackMaxAccuracyM
    /// The newest fix was too loose to use (so the person knows nothing is being recorded).
    var waitingForBetterFix = false
    /// False when the phone could not keep the walk going with the screen off, so it stops when the screen locks.
    var keptAlive = true
    /// There is no usable position (no permission, no fix or an old one): nothing is being recorded.
    var noFix = false

    var running: Bool { key != nil }
}

/// Records a path or area as the person walks it: a point is added from each fix that meets the accuracy the collection
/// asks for (or the person's stricter setting) and is far enough from the last point. It lives with the form's model, not
/// the map screen, and reads fixes itself, so it keeps going when the phone is locked or another app is open (background
/// location is on while it runs, the same way as streaming capture and the track log). Mirrors Android's `ShapeWalker`.
@MainActor
final class ShapeWalker: ObservableObject {
    @Published private(set) var state = WalkState()
    /// The points of the walk in progress, for a map that is open while it runs.
    @Published private(set) var points: [LatLon] = []

    private let source: FixSource
    private let startKeepAlive: () -> Bool
    private let stopKeepAlive: () -> Void
    /// Takes the claims that keep the receiver reading with the screen locked (a hold and fast updates) and returns the
    /// call that gives them back. The map lets go of its own when the app leaves the front, so the walk needs these.
    private let acquire: () -> () -> Void
    private var release: (() -> Void)?
    /// Told when a walk starts, so the form can write its draft before anything else happens.
    private let onStarted: (String) -> Void
    /// The signed-in person the walk belongs to (nil when unknown). Someone else signing in ends it.
    let owner: String?
    private var watch: Task<Void, Never>?
    private let requiredAccuracyM: () async -> Double?
    private let policy: () -> StreamPolicy
    private let onPoints: (String, [LatLon]) -> Void
    private var sub: AnyCancellable?
    private var task: Task<Void, Never>?
    private var recorder = StreamRecorder(StreamPolicy())
    private var lastSeen: Int64?

    /// Every walker that exists, so signing out can end a walk without the screen (see `stopAll`).
    private static var all: [WeakWalker] = []

    private struct WeakWalker { weak var walker: ShapeWalker? }

    /// Ends the walks that do not belong to `subject`, the person who just signed in. A session that ends by itself does
    /// not end a walk (the person may be mid-walk); someone else signing in does.
    static func stopIfNotFor(_ subject: String?) {
        all.removeAll { $0.walker == nil }
        for entry in all {
            if let walker = entry.walker, let owner = walker.owner, owner != subject { walker.stop() }
        }
    }

    /// Ends every walk now. Signing out calls it: nothing more is recorded for the person who left, even with the phone locked.
    static func stopAll() {
        all.removeAll { $0.walker == nil }
        for entry in all { entry.walker?.stop() }
    }

    init(source: FixSource, startKeepAlive: @escaping () -> Bool, stopKeepAlive: @escaping () -> Void,
         acquire: @escaping () -> () -> Void = { {} }, onStarted: @escaping (String) -> Void = { _ in }, owner: String? = nil,
         requiredAccuracyM: @escaping () async -> Double?, policy: @escaping () -> StreamPolicy = { StreamPolicy() },
         onPoints: @escaping (String, [LatLon]) -> Void) {
        self.source = source
        self.startKeepAlive = startKeepAlive
        self.stopKeepAlive = stopKeepAlive
        self.acquire = acquire
        self.onStarted = onStarted
        self.owner = owner
        self.requiredAccuracyM = requiredAccuracyM
        self.policy = policy
        self.onPoints = onPoints
        Self.all.append(WeakWalker(walker: self))
    }

    func isWalking(_ key: String) -> Bool { state.key == key }

    /// Start walking `key` from `current` points. The walk adds to them; nothing already drawn is touched.
    func start(key: String, current: [LatLon]) {
        if state.running { stop() }
        points = current
        guard source.permission == .granted else {
            state = WalkState(noFix: true)
            return
        }
        // Called from a tap in the visible app, which is what lets background location start.
        let kept = startKeepAlive()
        release = acquire()
        state = WalkState(key: key, keptAlive: kept)
        onStarted(key)
        startWatch(key)
        lastSeen = nil
        recorder = StreamRecorder(policy())
        task = Task { [weak self] in
            guard let self else { return }
            let required = await self.requiredAccuracyM() ?? StreamPolicy.fallbackMaxAccuracyM
            if Task.isCancelled || self.state.key != key { return }
            self.state.requiredM = required
            var p = self.policy()
            p.maxAccuracyM = required
            self.recorder = StreamRecorder(p)
            self.sub = self.source.fixes.sink { [weak self] fix in
                self?.offer(fix, key: key)
            }
        }
    }

    /// Stop walking. The points walked so far stay with the form.
    func stop() {
        task?.cancel()
        task = nil
        sub?.cancel()
        sub = nil
        watch?.cancel()
        watch = nil
        release?()
        release = nil
        if state.running { stopKeepAlive() }
        state = WalkState()
    }

    /// Once a second: a receiver that has gone quiet (indoors, under trees) sends nothing to react to, so the screen is
    /// told here that nothing is being recorded.
    private func startWatch(_ key: String) {
        watch?.cancel()
        watch = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_000_000_000)
                guard let self, !Task.isCancelled, self.state.key == key else { return }
                let quiet = self.source.fix.map { $0.ageMs(GpsFix.nowElapsedMs()) > CaptureModel.staleAfterMs } ?? true
                if quiet != self.state.noFix { self.state.noFix = quiet }
            }
        }
    }

    private func offer(_ fix: GpsFix?, key: String) {
        guard state.key == key, let fix, fix.elapsedMs != lastSeen else { return }
        lastSeen = fix.elapsedMs
        if fix.ageMs(GpsFix.nowElapsedMs()) > CaptureModel.staleAfterMs {
            state.noFix = true
            return
        }
        if points.count >= ShapeAnswer.maxVertices { return }
        switch recorder.offer(fix, last: points.last) {
        case .keep:
            points.append(LatLon(lat: fix.lat, lon: fix.lon))
            state.waitingForBetterFix = false
            state.noFix = false
            onPoints(key, points)
        case .skipAccuracy:
            state.skipped += 1
            state.waitingForBetterFix = true
            state.noFix = false
        case .skip:
            state.waitingForBetterFix = false
            state.noFix = false
        }
    }
}

/// Where one form's drawings are saved, so a walk survives the app being killed: a small file named for the form's draft
/// (or the record being edited), owned by an account so another account never sees it. Mirrors Android's `ShapeDraftFile`.
struct ShapeDraftFile {
    let url: URL
    let owner: String

    private struct Stored: Codable {
        var owner: String
        var drafts: [String: [LatLon]]
    }

    /// The file for `scopeId` in `dir`; names that are not safe are made so. Files left by forms never finished are pruned.
    static func forScope(dir: URL, scopeId: String, owner: String) -> ShapeDraftFile {
        let fm = FileManager.default
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        let cutoff = Date().addingTimeInterval(-30 * 24 * 60 * 60)
        for file in (try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey])) ?? [] {
            if let when = try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate, when < cutoff {
                try? fm.removeItem(at: file)
            }
        }
        let safe = String(scopeId.map { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" ? $0 : "_" })
        return ShapeDraftFile(url: dir.appendingPathComponent(safe + ".json"), owner: owner)
    }

    func read() -> [String: [LatLon]] {
        guard let data = try? Data(contentsOf: url), let stored = try? JSONDecoder().decode(Stored.self, from: data),
              stored.owner == owner else { return [:] }
        return stored.drafts.filter { !$0.value.isEmpty }
    }

    /// Saves `drafts`, or removes the file when there are none.
    func write(_ drafts: [String: [LatLon]]) {
        if drafts.isEmpty {
            try? FileManager.default.removeItem(at: url)
            return
        }
        guard let data = try? JSONEncoder().encode(Stored(owner: owner, drafts: drafts)) else { return }
        try? data.write(to: url, options: .atomic)
    }

    func delete() { try? FileManager.default.removeItem(at: url) }

    /// Removes every saved drawing in `dir` that belongs to `owner` (the account's data is cleared from the phone).
    static func removeOwned(dir: URL, owner: String) {
        let fm = FileManager.default
        for file in (try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)) ?? [] {
            if let data = try? Data(contentsOf: file), let stored = try? JSONDecoder().decode(Stored.self, from: data), stored.owner == owner {
                try? fm.removeItem(at: file)
            }
        }
    }
}
