// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import UIKit

/// Sending what was captured. One pass at a time: a request made while one is running is folded into a second
/// pass right after it, so a record submitted mid-send still goes out.
/// Runs work with a limit on how long it may go without progress: past it the work is cancelled and `TimedOut` is thrown.
/// A slow upload that keeps finishing files is never cut off; only a pass that stops moving is.
enum OutboxTimeout {
    struct TimedOut: Error {}

    /// The work calls `touch` each time it gets somewhere (a file stored, a row done).
    final class Progress: @unchecked Sendable {
        private let lock = NSLock()
        private var last = Date()
        func touch() { lock.lock(); last = Date(); lock.unlock() }
        var idle: TimeInterval { lock.lock(); defer { lock.unlock() }; return Date().timeIntervalSince(last) }
    }

    static func run<T: Sendable>(idleSeconds: TimeInterval, checkEvery: TimeInterval = 5,
                                 _ work: @escaping @Sendable (Progress) async throws -> T) async throws -> T {
        let progress = Progress()
        return try await withThrowingTaskGroup(of: T.self) { group in
            group.addTask { try await work(progress) }
            group.addTask {
                while true {
                    try await Task.sleep(nanoseconds: UInt64(checkEvery * 1_000_000_000))
                    if progress.idle > idleSeconds { throw TimedOut() }
                }
            }
            defer { group.cancelAll() }
            guard let first = try await group.next() else { throw TimedOut() }
            return first
        }
    }
}

extension AppModel {
    /// A pass that makes no progress (no file stored, no row done) for this long is cancelled and retried. A slow link that keeps
    /// moving files is left alone.
    static let passIdleSeconds: TimeInterval = 300

    /// Send every collection's queued rows for the signed-in account. `manual` ignores the retry backoff (the
    /// person pressed Sync now). Nil when signed out or no portal is known.
    @discardableResult
    func syncOutbox(manual: Bool) async -> SyncResult? {
        if drainRunning {
            drainAgain = true
            if manual { drainAgainManual = true }
            return nil
        }
        guard let client, let scope = await accountScope() else { return nil }
        // A pass is starting: it replaces any wait for a retry (it will set a new one if rows are left).
        retryTask?.cancel()
        retryTask = nil
        if engine == nil { engine = try? FieldEngine.load() }
        guard let engine else { return nil }
        drainRunning = true
        setSyncing(true)
        let end = beginBackgroundWork("outbox-drain")
        defer {
            end()
            drainRunning = false
            drainAgain = false
            drainAgainManual = false
            lastPassEnd = Date()
            setSyncing(false)
            bumpSyncGeneration()
        }
        let drain = QueueDrain(db: database, engine: FieldEngineDrain(engine: engine), api: client, blobs: blobStore,
                               sessionMatches: { [weak self] scope in await self?.accountScope() == scope })
        // What this account may do now, asked once per collection with this person's work to send, all inside one limit,
        // before anything is sent. Only an answer changes what the phone holds; a slow or missing one changes nothing and never holds the sync (see FieldAccessRefresh).
        let toCheck = (try? await database.collectionsToCheck(scope: scope)) ?? []
        if !toCheck.isEmpty {
            let database = self.database
            _ = await FieldAccessRefresh.refreshAll(collectionIds: toCheck, check: { await client.checkFieldAccess(collectionId: $0) },
                                                    keep: { id, access in try await FieldAccessRefresh.keepInDatabase(database, scope: scope, collectionId: id, access: access) })
        }
        var total = SyncResult()
        var again = false
        var passManual = manual
        repeat {
            again = false
            let ids = (try? await database.collectionIdsWithWork()) ?? []
            for id in ids {
                if Task.isCancelled { return total }
                // A failure of one collection's pass does not stop the others; its rows stay for the next one.
                do {
                    let manualPass = passManual
                    total.add(try await OutboxTimeout.run(idleSeconds: Self.passIdleSeconds) { progress in
                        drain.onProgress = { progress.touch() }
                        // Bytes leaving the phone count too, so one big upload on a slow link is not cut off while it moves.
                        client.uploadProgress = { progress.touch() }
                        defer { client.uploadProgress = nil }
                        return try await drain.drain(collectionId: id, scope: scope, manual: manualPass)
                    })
                } catch is OutboxTimeout.TimedOut {
                    // A send that hangs must not hold every later one: the pass is cut off and its row is picked up again.
                    let reason = QueueDrain.message("sync.unexpected", ["error": String(localized: "outbox_pass_timed_out")])
                    try? await database.noteDrainFailure(collectionId: id, scope: scope, reason: reason.jsonString)
                    total.remaining += await unsentLeft(collectionId: id, scope: scope)
                } catch is CancellationError {
                    return total
                } catch {
                    // Said on the rows, so the outbox and the details show why nothing went, not "Queued" with no reason.
                    let reason = QueueDrain.message("sync.unexpected", ["error": error.localizedDescription])
                    try? await database.noteDrainFailure(collectionId: id, scope: scope, reason: reason.jsonString)
                    total.remaining += await unsentLeft(collectionId: id, scope: scope)
                }
            }
            if drainAgain {
                drainAgain = false
                passManual = passManual || drainAgainManual
                drainAgainManual = false
                again = true
            }
        } while again
        await postQueueManifest(scope: scope)
        scheduleRetry(after: total)
        return total
    }

    /// What a collection still owes after a pass that threw or timed out: its unsent rows (a refused one is for a person, not
    /// a retry), and at least 1, so the retry is still set for a collection whose only work was files following their record
    /// (Android counts `max(1, pending)` on a timeout).
    private func unsentLeft(collectionId: String, scope: AccountScope) async -> Int {
        let rows = ((try? await database.queuedRows(collectionId: collectionId)) ?? [])
            .filter { scope.ownsQueueRow($0) && $0.syncStatus != "rejected" && $0.syncStatus != "synced" }
        return max(1, rows.count)
    }

    /// Tell the portal what is still waiting on this phone (metadata only), so an admin sees a queue that stuck or one that
    /// just emptied. Best effort: a failed post is dropped and the next pass reports again.
    private func postQueueManifest(scope: AccountScope) async {
        guard let client else { return }
        let collections = (try? await database.allCollections()) ?? []
        var queue: [QueueRecord] = []
        for c in collections { queue += (try? await database.queuedRows(collectionId: c.id)) ?? [] }
        let agent = "GratisGIS Field/\(AppVersion.current) (iOS \(UIDevice.current.systemVersion); \(UIDevice.current.model))"
        let used = (try? FieldDatabase.supportDirectory()).map { QueueManifest.storageUsage($0) }
        let body = QueueManifest.build(deviceFingerprint: QueueManifest.deviceFingerprint(), scope: scope, collections: collections,
                                       queue: queue, storageUsage: used, userAgent: agent)
        try? await client.postQueueManifest(body)
    }

    /// Rows that did not go (no signal, a server error) are tried again while the app is open, after 30 s, then 60 s,
    /// doubling, as Android's background job does. Each retry is an ordinary pass, so it takes the same claims and the same
    /// per-row backoff as any other: a row another pass is sending is skipped, and an insert that may already have reached
    /// the portal is checked before it is sent again. Not in the "Sync now only" mode, and not for rows only a person can fix.
    private func scheduleRetry(after result: SyncResult) {
        guard result.remaining > 0, SendPolicy.clean(sendMinutes) != SendPolicy.manual else { retryAttempt = 0; return }
        if result.synced > 0 { retryAttempt = 0 }
        let wait = RetryBackoff.delay(attempt: retryAttempt)
        retryAttempt += 1
        retryTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(wait * 1_000_000_000))
            guard !Task.isCancelled, let self else { return }
            self.retryTask = nil
            await self.syncOutbox(manual: false)
        }
    }

    /// A pass in the background of whatever the person is doing: after a capture, on returning to the app, when the
    /// network comes back.
    /// Obeys the send setting: right away, held until N minutes after the last pass, or never (Sync now only). A record
    /// saved a moment ago is also held until its Undo window ends.
    func syncSoon() {
        let hold = lastCapture.map { $0.at.addingTimeInterval(LastCapture.window) }
        switch SendPolicy.decide(minutes: sendMinutes, lastPassEnd: lastPassEnd, now: Date(), holdUntil: hold) {
        case .never:
            delayedSync?.cancel()
            delayedSync = nil
        case .now:
            delayedSync?.cancel()
            delayedSync = nil
            Task { await syncOutbox(manual: false) }
        case .wait(let seconds):
            // Replaced each time, so a timer started before the app was backgrounded cannot fire late.
            delayedSync?.cancel()
            delayedSync = Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                guard !Task.isCancelled, let self else { return }
                self.delayedSync = nil
                self.syncSoon()
            }
        }
    }

    /// The person changed the setting: drop a wait made under the old one and look again.
    func sendModeChanged(_ minutes: Int) {
        sendMinutes = SendPolicy.clean(minutes)
        delayedSync?.cancel()
        delayedSync = nil
        syncSoon()
    }
}

extension AppModel {
    func makeOutboxViewModel() -> OutboxViewModel {
        if engine == nil { engine = try? FieldEngine.load() }
        return OutboxViewModel(db: database, blobs: blobStore, engine: engine.map { FieldEngineDrain(engine: $0) },
                               reapplier: { [weak self] in await self?.makeReapplyDrain() }, scope: { [weak self] in await self?.accountScope() },
                        sync: { [weak self] manual in await self?.syncOutbox(manual: manual) })
    }
}

extension AppModel {
    /// The sender a re-apply of a refused edit uses: the portal client, with the same engine and file store as a pass.
    func makeReapplyDrain() -> QueueDrain? {
        guard let client else { return nil }
        if engine == nil { engine = try? FieldEngine.load() }
        guard let engine else { return nil }
        return QueueDrain(db: database, engine: FieldEngineDrain(engine: engine), api: client, blobs: blobStore,
                          sessionMatches: { [weak self] scope in await self?.accountScope() == scope })
    }
}

extension AppModel {
    /// Whether this run's video recovery has run (once per launch).
    @MainActor private static var recoveredVideos = false

    /// Once at launch: files that belong to nothing are removed.
    func sweepBlobs() async {
        await blobStore?.sweep()
        // A video recording the app ended before it was kept: finished and delivered to its form now.
        guard let store = blobStore else { return }
        let environment = PhotoSupport.Environment(currentScope: { [weak self] in await self?.accountScope() },
                                                   notify: { [weak self] text in self?.lateNotice = text })
        // Once per launch.
        guard !Self.recoveredVideos else { return }
        Self.recoveredVideos = true
        await VideoPending.recover(store: store, db: database, environment: environment)
    }

    /// How many records of this account are waiting to go (or refused), for the badge on the home's Outbox button.
    func outboxBadgeCount() async -> Int {
        guard let scope = await accountScope() else { return 0 }
        return ((try? await database.queuedRows(scope: scope)) ?? []).count
    }

    /// This account's queued rows, again after every change to the queue. Empty stream when signed out.
    func queuedRowsStream() async -> AsyncStream<[QueueRecord]> {
        guard let scope = await accountScope() else { return AsyncStream { $0.finish() } }
        return database.observeQueuedRows(scope: scope)
    }

    /// The count the sign-out dialog and Account use: unsent rows plus records whose files are still going. Empty stream when signed out.
    func unsentTotalStream() async -> AsyncStream<Int> {
        guard let scope = await accountScope() else { return AsyncStream { $0.finish() } }
        return database.observeUnsentTotal(scope: scope)
    }

    /// How many drafts of this account wait on each collection, for the chip on its card.
    func draftCounts() async -> [String: Int] {
        guard let scope = await accountScope() else { return [:] }
        return Self.draftCounts((try? await database.allDrafts()) ?? [], scope: scope)
    }

    static func draftCounts(_ drafts: [DraftRecord], scope: AccountScope) -> [String: Int] {
        var out: [String: Int] = [:]
        for d in drafts where scope.ownsDraft(d) { out[d.collectionId, default: 0] += 1 }
        return out
    }

    /// The same counts, again after every change to the drafts.
    func draftCountsStream() async -> AsyncStream<[String: Int]> {
        guard let scope = await accountScope() else { return AsyncStream { $0.finish() } }
        let rows = database.observeDrafts()
        return AsyncStream { continuation in
            let pump = Task {
                for await drafts in rows { continuation.yield(Self.draftCounts(drafts, scope: scope)) }
                continuation.finish()
            }
            continuation.onTermination = { _ in pump.cancel() }
        }
    }

    /// What this account has waiting or refused, for each collection.
    func unsentByCollection() async -> [String: UnsentCounts] {
        guard let scope = await accountScope() else { return [:] }
        return UnsentCounts.byCollection((try? await database.queuedRows(scope: scope)) ?? [])
    }
}

/// The record saved last, and when: the Undo bar offers to drop it for a short while.
struct LastCapture: Equatable {
    var collectionId: String
    var dataLayerId: String
    var layerKey: String
    var globalId: String
    var at: Date
    /// The names of questions the phone could not ask, so the record has no answer for them. Empty for most forms.
    var leftBlank: [String] = []

    /// How long Undo stays on offer after a save.
    static let window: TimeInterval = 10
}

extension AppModel {
    /// Throws away the record just saved while it is still waiting to be sent, with its photos and its place in Recent.
    /// False when it is already on its way or sent: nothing is ever half undone.
    func undoLastCapture() async -> Bool {
        guard let c = lastCapture, let scope = await accountScope() else { return false }
        guard let gone = try? await database.undoInsert(collectionId: c.collectionId, dataLayerId: c.dataLayerId, layerKey: c.layerKey,
                                                        globalId: c.globalId, scope: scope) else { return false }
        await blobStore?.deleteAll(collectionId: gone.collectionId, dataLayerId: gone.dataLayerId, layerKey: gone.layerKey, globalId: gone.globalId,
                                   forgettingEditOf: scope)
        lastCapture = nil
        undoneGlobalId = c.globalId
        return true
    }
}

extension AppModel {
    /// The diagnostics file's text for the signed-in account (what the app knows about itself, never what was collected).
    func diagnosticsText(storage shown: StorageReport, online: Bool) async -> String {
        // The leftover-files count looks at every file, so it runs only here, when the diagnostics are made, not on each refresh.
        var storage = shown
        if let dir = try? FieldDatabase.supportDirectory() { storage.leftover = await LeftoverFiles.scan(db: database, supportDir: dir) }
        let device = UIDevice.current
        var machine = utsname()
        uname(&machine)
        let model = withUnsafeBytes(of: &machine.machine) { String(decoding: $0.prefix(while: { $0 != 0 }), as: UTF8.self) }
        if engine == nil { engine = try? FieldEngine.load() }
        let info = DiagnosticsInfo(
            appVersion: AppVersion.current, engineVersion: engine?.info.engineVersion,
            osRelease: "\(device.systemVersion)", device: model.isEmpty ? device.model : model,
            locale: Locale.current.identifier, portalHost: URL(string: portalUrl)?.host, online: online)
        guard let scope = await accountScope() else {
            return Diagnostics.report(info: info, now: Date(), storage: storage, collectionCount: 0, queue: [], blobs: [], log: Diagnostics.recentLog(maxLines: 300))
        }
        let collections = ((try? await database.allCollections()) ?? []).filter { scope.ownsCollection($0) }
        let queue = (try? await database.queuedRows(scope: scope)) ?? []
        let blobs = (try? await database.blobs(scope: scope)) ?? []
        return Diagnostics.report(info: info, now: Date(), storage: storage, collectionCount: collections.count, queue: queue, blobs: blobs,
                                  log: Diagnostics.recentLog(maxLines: 300))
    }
}
