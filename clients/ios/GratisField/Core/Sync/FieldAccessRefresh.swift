// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Asks the portal what this account may do in a collection at the start of a sync, so the phone does not keep offering what
/// the portal now refuses (a layer the map turned to view only, a share that was taken away). The same rules as Android's
/// `FieldAccessRefresh`.
///
/// Only an answer changes anything. A refusal, no answer at all (no connection, a server fault, an expired session) or a slow
/// answer leaves what the phone holds exactly as it was: a check that fails must never hide a button, show "not allowed" or
/// touch a queued record. Unsent work is never changed here; the portal decides each record when it is sent.
enum FieldAccessRefresh {
    /// The check waits this long. A slow link must not hold up the sync that follows it.
    static let timeoutSeconds: TimeInterval = 8

    /// The access to keep from the portal's reply, or nil when nothing should change: any reply but an answer, or an answer
    /// that names no layer at all.
    static func accessToKeep(_ reply: FieldAccessCheck?) -> CollectionFieldAccess? {
        guard case .answered(let access)? = reply, !access.layers.isEmpty else { return nil }
        return access
    }

    /// `layers` with Add turned off wherever `access` says this account may not add. It never turns Add on: that waits for
    /// the next download, which reads the layer's own settings again. Only the layers that changed come back.
    static func withAddLowered(_ layers: [LayerRecord], access: CollectionFieldAccess) -> [LayerRecord] {
        layers.compactMap { layer in
            guard layer.addable, let entry = access.entry(dataLayerId: layer.dataLayerId, layerKey: layer.layerKey), !entry.canAdd else { return nil }
            var lowered = layer
            lowered.addable = false
            return lowered
        }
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
        guard let access = accessToKeep(reply) else { return false }
        do { try await keep(access) } catch { return false }
        return true
    }

    /// Keeps `access` where the details sheet and the drain read it, and turns Add off on layers it no longer allows.
    static func keepInDatabase(_ db: FieldDatabase, scope: AccountScope, collectionId: String, access: CollectionFieldAccess) async throws {
        try await db.upsert(FormRecord(id: CollectionFieldAccess.key(collectionId, scope: scope), schemaJson: access.encoded,
                                       requiredEngineVersion: nil, cachedAt: SubmissionRecord.stamp(Date())))
        for layer in withAddLowered(try await db.layers(collectionId: collectionId), access: access) { try await db.upsert(layer) }
    }
}
