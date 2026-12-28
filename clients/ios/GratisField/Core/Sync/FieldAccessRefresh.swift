// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Asks the portal what this account may do in a collection at the start of a sync, so the phone does not keep offering what
/// the portal now refuses (a layer the map turned to view only, a share that was taken away). The same rules as Android's
/// `FieldAccessRefresh`.
///
/// Only an answer changes anything. A refusal, no answer at all (no connection, a server fault, an expired session) or a slow
/// answer leaves what the phone holds exactly as it was: a check that fails must never hide a button, show "not allowed" or
/// touch a queued record. What changes is this person's own stored access: the layer rows are never written. Unsent work is never changed here; the portal decides each record when it is sent.
enum FieldAccessRefresh {
    /// All the checks together wait this long. A slow link must not hold up the sync that follows them.
    static let timeoutSeconds: TimeInterval = 8

    /// The access to keep from the portal's reply, or nil when nothing should change: any reply but an answer, or an answer
    /// that names no layer at all.
    static func accessToKeep(_ reply: FieldAccessCheck?) -> CollectionFieldAccess? {
        guard case .answered(let access)? = reply, !access.layers.isEmpty else { return nil }
        return access
    }

    /// The collections this person has something to send in: a record waiting or failed, a file waiting or left half sent, an
    /// attachment delete waiting. Another person's work and records the portal has already refused never need an answer.
    static func collectionsWithWork(scope: AccountScope, queue: [QueueRecord], blobs: [BlobRecord], deletes: [AttachmentDeleteRecord]) -> [String] {
        var seen = Set<String>(), out: [String] = []
        func add(_ id: String) { if seen.insert(id).inserted { out.append(id) } }
        for r in queue where scope.ownsQueueRow(r) && ["pending", "failed"].contains(r.syncStatus) { add(r.collectionId) }
        for r in blobs where scope.ownsBlob(r) && ["pending", "failed", "insert-sent"].contains(r.state) { add(r.collectionId) }
        for r in deletes where scope.ownsAttachmentDelete(r) && ["pending", "failed"].contains(r.state) { add(r.collectionId) }
        return out
    }

    /// Asks, and hands what is worth keeping to `keep`. True when an answer was kept. A check that fails, is refused or takes
    /// longer than `timeout` keeps nothing.
    static func refresh(collectionId: String, timeout: TimeInterval = timeoutSeconds,
                        check: @escaping @Sendable (String) async -> FieldAccessCheck,
                        keep: (CollectionFieldAccess) async throws -> Void) async -> Bool {
        let reply: FieldAccessCheck? = await withTaskGroup(of: FieldAccessCheck?.self) { group in
            group.addTask { await check(collectionId) }
            group.addTask {
                try? await Task.sleep(nanoseconds: UInt64(max(0, timeout) * 1_000_000_000))
                return nil
            }
            var first: FieldAccessCheck?
            if let next = await group.next() { first = next }
            group.cancelAll()
            return first
        }
        // A check that finished only because it was cancelled (the overall limit ran out) keeps nothing.
        guard !Task.isCancelled, let access = accessToKeep(reply) else { return false }
        do { try await keep(access) } catch { return false }
        return true
    }

    /// Asks about every collection in `collectionIds` side by side, all inside one overall limit of `total` seconds. What is
    /// not answered in time stays as it was. Returns how many answers were kept.
    static func refreshAll(collectionIds: [String], total: TimeInterval = timeoutSeconds,
                           check: @escaping @Sendable (String) async -> FieldAccessCheck,
                           keep: @escaping @Sendable (String, CollectionFieldAccess) async throws -> Void) async -> Int {
        if collectionIds.isEmpty { return 0 }
        return await withTaskGroup(of: Bool?.self) { group in
            // The one limit: when this finishes first, whatever is still being asked is cancelled and left as it was.
            group.addTask {
                try? await Task.sleep(nanoseconds: UInt64(max(0, total) * 1_000_000_000))
                return nil
            }
            for id in collectionIds {
                group.addTask { await refresh(collectionId: id, timeout: total, check: check, keep: { try await keep(id, $0) }) }
            }
            var kept = 0, waiting = collectionIds.count
            while waiting > 0, let next = await group.next() {
                guard let answered = next else { break }
                waiting -= 1
                if answered { kept += 1 }
            }
            group.cancelAll()
            return kept
        }
    }

    /// Keeps `access` where the details sheet, the Add buttons and the drain read it. Only this person's own record is
    /// written: the layer rows are never touched, so a download landing at the same moment is never overwritten.
    static func keepInDatabase(_ db: FieldDatabase, scope: AccountScope, collectionId: String, access: CollectionFieldAccess) async throws {
        try await db.upsert(FormRecord(id: CollectionFieldAccess.key(collectionId, scope: scope), schemaJson: access.encoded,
                                       requiredEngineVersion: nil, cachedAt: SubmissionRecord.stamp(Date())))
    }
}
