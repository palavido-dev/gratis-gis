// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Sending what was captured. One pass at a time: a request made while one is running is folded into a second
/// pass right after it, so a record submitted mid-send still goes out.
extension AppModel {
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
            setSyncing(false)
            bumpSyncGeneration()
        }
        let drain = QueueDrain(db: database, engine: FieldEngineDrain(engine: engine), api: client, blobs: blobStore,
                               sessionMatches: { [weak self] scope in await self?.accountScope() == scope })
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
                    total.add(try await drain.drain(collectionId: id, scope: scope, manual: passManual))
                } catch is CancellationError {
                    return total
                } catch {
                    // Said on the rows, so the outbox and the details show why nothing went, not "Queued" with no reason.
                    let reason = QueueDrain.message("sync.unexpected", ["error": error.localizedDescription])
                    try? await database.noteDrainFailure(collectionId: id, scope: scope, reason: reason.jsonString)
                }
            }
            if drainAgain {
                drainAgain = false
                passManual = passManual || drainAgainManual
                drainAgainManual = false
                again = true
            }
        } while again
        return total
    }

    /// A pass in the background of whatever the person is doing: after a capture, on returning to the app, when the
    /// network comes back.
    func syncSoon() {
        Task { await syncOutbox(manual: false) }
    }
}

extension AppModel {
    func makeOutboxViewModel() -> OutboxViewModel {
        if engine == nil { engine = try? FieldEngine.load() }
        return OutboxViewModel(db: database, blobs: blobStore, engine: engine.map { FieldEngineDrain(engine: $0) }, scope: { [weak self] in await self?.accountScope() },
                        sync: { [weak self] manual in await self?.syncOutbox(manual: manual) })
    }
}

extension AppModel {
    /// Once at launch: files that belong to nothing are removed.
    func sweepBlobs() async { await blobStore?.sweep() }

    /// How many records of this account are waiting to go (or refused), for the badge on the home's Outbox button.
    func outboxBadgeCount() async -> Int {
        guard let scope = await accountScope() else { return 0 }
        return ((try? await database.queuedRows(scope: scope)) ?? []).count
    }
}
