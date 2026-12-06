// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The two portal calls an insert needs. A protocol so the drain's rules can be tested without a network.
protocol FeatureWriteAPI {
    func insertFeature(dataLayerId: String, layerKey: String, collectionId: String, globalId: String,
                       geometry: JSONValue?, properties: JSONValue) async throws
    func featuresByEntity(dataLayerId: String, layerKey: String, collectionId: String, globalId: String) async throws -> Data
}

/// The engine's replay policy: which rows go this pass, whether a refusal is final, whose row it is.
protocol DrainEngine {
    /// The ids of the rows to send now: at most one per feature, the oldest, and only when it is claimable.
    func chainHeads(rows: [QueueRecord], nowMs: Double, ignoreBackoff: Bool) async throws -> [String]
    /// `done`, `retry` or `rejected` for a failed status code.
    func outcome(status: Int, op: String, code: String?) async throws -> String
    func isOwnedBy(_ row: QueueRecord, userId: String) async throws -> Bool
}

struct FieldEngineDrain: DrainEngine {
    let engine: FieldEngine

    private static func engineRow(_ r: QueueRecord) -> JSONValue {
        var o: JSONObject = [
            "id": .string(r.id), "dataLayerId": .string(r.dataLayerId), "layerKey": .string(r.layerKey), "globalId": .string(r.globalId),
            "queuedAt": .string(r.queuedAt), "syncStatus": .string(r.syncStatus),
        ]
        if let t = r.lastAttemptAt { o["lastAttemptAt"] = .string(t) }
        if let n = r.retryCount { o["retryCount"] = .number(Double(n)) }
        return .object(o)
    }

    func chainHeads(rows: [QueueRecord], nowMs: Double, ignoreBackoff: Bool) async throws -> [String] {
        let args: JSONValue = .object([
            "rows": .array(rows.map(Self.engineRow)), "nowMs": .number(nowMs),
            "options": .object(["ignoreBackoff": .bool(ignoreBackoff)]),
        ])
        guard case .array(let heads) = try await engine.callJSON("queue.chainHeads", args) else { return [] }
        return heads.compactMap { $0["id"]?.stringValue }
    }

    func outcome(status: Int, op: String, code: String?) async throws -> String {
        var o: JSONObject = ["status": .number(Double(status)), "op": .string(op)]
        if let code { o["code"] = .string(code) }
        return try await engine.callJSON("sync.outcome", .object(o)).stringValue ?? "retry"
    }

    func isOwnedBy(_ row: QueueRecord, userId: String) async throws -> Bool {
        var r: JSONObject = [:]
        if let owner = row.ownerUserId { r["ownerUserId"] = .string(owner) }
        let args: JSONValue = .object(["row": .object(r), "currentUserId": .string(userId)])
        return try await engine.callJSON("queue.isOwnedBy", args).boolValue ?? false
    }
}

struct SyncResult: Equatable {
    var processed = 0
    var synced = 0
    var failed = 0
    var rejected = 0
    /// Rows still waiting or failed (not counting the refused ones, which need a person).
    var remaining = 0

    mutating func add(_ o: SyncResult) {
        processed += o.processed
        synced += o.synced
        failed += o.failed
        rejected += o.rejected
        remaining += o.remaining
    }
}

/// Sends one collection's queued rows to the portal. Mirrors Android's `QueueDrain`, which mirrors the web's
/// `syncQueue`, step for step:
///
/// - the engine picks at most one row per feature (the oldest, and only when claimable; the retry backoff and the
///   stale-claim reclaim are inside that call);
/// - the claim is a conditional UPDATE, so two drains cannot send the same row;
/// - from the claim on the row is marked as possibly on the server, and a marked insert is looked up on the
///   server before it is sent again;
/// - the engine decides, from the status, whether a refusal is final;
/// - a network failure (no answer at all) puts the row back without counting an attempt;
/// - only the signed-in account's rows for this portal go, and the drain stops at the next row if the session moved
///   to another account;
/// - anything unexpected parks that one row as failed and the drain moves on.
///
/// Only inserts are queued so far. Edits and deletes (and the files a form captured) arrive with their own
/// slices; a row of another kind is left as it is, not claimed.
final class QueueDrain {
    private let db: FieldDatabase
    private let engine: DrainEngine
    private let api: FeatureWriteAPI
    private let sessionMatches: (AccountScope) async -> Bool
    private let now: () -> Date

    init(db: FieldDatabase, engine: DrainEngine, api: FeatureWriteAPI, now: @escaping () -> Date = Date.init,
         sessionMatches: @escaping (AccountScope) async -> Bool = { _ in true }) {
        self.db = db
        self.engine = engine
        self.api = api
        self.now = now
        self.sessionMatches = sessionMatches
    }

    func drain(collectionId: String, scope: AccountScope, manual: Bool) async throws -> SyncResult {
        var result = SyncResult()
        var mine: [QueueRecord] = []
        for row in try await db.queuedRows(collectionId: collectionId) where row.portal == scope.portal {
            if try await engine.isOwnedBy(row, userId: scope.userId) { mine.append(row) }
        }
        let sendable = mine.filter { $0.op == "insert" }
        let heads = try await engine.chainHeads(rows: sendable, nowMs: now().timeIntervalSince1970 * 1000, ignoreBackoff: manual)
        let byId = Dictionary(uniqueKeysWithValues: sendable.map { ($0.id, $0) })

        for id in heads {
            guard let record = byId[id] else { continue }
            if await !sessionMatches(scope) { break }
            try Task.checkCancellation()
            let attemptAt = Self.stamp(now())
            guard try await db.claimQueueRow(collectionId: collectionId, id: record.id, expectedStatus: record.syncStatus,
                                             expectedAttemptAt: record.lastAttemptAt, attemptAt: attemptAt) else { continue }
            result.processed += 1
            switch await replay(record) {
            case .done(let sent):
                try await db.deleteQueueRow(collectionId: collectionId, id: record.id)
                await cacheInserted(record, sent: sent, scope: scope)
                result.synced += 1
            case .unreachable(let reason):
                var back = record
                back.syncStatus = record.syncStatus == "failed" ? "failed" : "pending"
                back.mayHaveReachedServer = true
                back.failureJson = reason.jsonString
                try await db.saveQueueRow(back)
                result.failed += 1
            case .refused(let reason, let terminal):
                var parked = record
                parked.syncStatus = terminal ? "rejected" : "failed"
                parked.mayHaveReachedServer = true
                parked.failureJson = reason.jsonString
                parked.retryCount = (record.retryCount ?? 0) + 1
                parked.lastAttemptAt = Self.stamp(now())
                try await db.saveQueueRow(parked)
                if terminal { result.rejected += 1 } else { result.failed += 1 }
            case .cancelled:
                // The request may have reached the server: the row stays 'syncing' on purpose. A later edit cannot fold
                // into it, and the engine hands it to the next drain once the claim is stale.
                throw CancellationError()
            }
        }

        let after = try await db.queuedRows(collectionId: collectionId).filter { $0.portal == scope.portal && $0.ownerUserId == scope.userId }
        result.remaining = after.filter { $0.syncStatus != "rejected" }.count
        result.rejected = after.filter { $0.syncStatus == "rejected" }.count
        return result
    }

    private enum Replay {
        case done(sent: JSONValue?)
        case unreachable(JSONValue)
        case refused(JSONValue, terminal: Bool)
        case cancelled
    }

    private func replay(_ r: QueueRecord) async -> Replay {
        let geometry = r.geometryJson.flatMap { JSONValue.parse($0) }
        let properties = r.propertiesJson.flatMap { JSONValue.parse($0) } ?? .object([:])
        do {
            // An earlier attempt may have created it with only the answer lost: look before sending again.
            if r.mayHaveReachedServer, try await insertLanded(r) { return .done(sent: properties) }
            try await api.insertFeature(dataLayerId: r.dataLayerId, layerKey: r.layerKey, collectionId: r.collectionId,
                                        globalId: r.globalId, geometry: geometry, properties: properties)
            return .done(sent: properties)
        } catch let e as PortalError {
            return await refused(e, op: r.op)
        } catch is CancellationError {
            return .cancelled
        } catch let e as URLError {
            if e.code == .cancelled && Task.isCancelled { return .cancelled }
            return .unreachable(Self.message("sync.networkUnavailableDetail", ["error": e.localizedDescription]))
        } catch {
            if Task.isCancelled { return .cancelled }
            return .refused(Self.message("sync.unexpected", ["error": error.localizedDescription]), terminal: false)
        }
    }

    private func refused(_ e: PortalError, op: String) async -> Replay {
        if case .conflict = e { return .refused(Self.message("sync.serverRefused", ["serverMessage": e.message]), terminal: true) }
        var code: String?
        if case .auth(_, _, let c) = e { code = c }
        let verdict = (try? await engine.outcome(status: e.status, op: op, code: code)) ?? "retry"
        switch verdict {
        case "done": return .done(sent: nil)
        case "rejected": return .refused(Self.message("sync.serverRefused", ["serverMessage": e.message]), terminal: true)
        default:
            return .refused(Self.message("sync.serverRefusedWithStatus", ["serverMessage": e.message, "status": String(e.status)]), terminal: false)
        }
    }

    /// Whether the server already holds the feature this insert creates. A 404 reads as no; anything else propagates
    /// and is handled like a failed send.
    private func insertLanded(_ r: QueueRecord) async throws -> Bool {
        let data: Data
        do {
            data = try await api.featuresByEntity(dataLayerId: r.dataLayerId, layerKey: r.layerKey, collectionId: r.collectionId, globalId: r.globalId)
        } catch PortalError.notFound(_) { return false }
        guard let text = String(data: data, encoding: .utf8), case .array(let features)? = JSONValue.parse(text)?["features"] else { return false }
        return !features.isEmpty
    }

    /// Keep a feature this phone just sent as a cached copy, so it stays on the map the moment its queue row is gone.
    /// The server's own copy is best (it carries `_observation_id`, `_created_by` and `_created_at`); without it the
    /// copy is built from what was sent. A copy a pull already wrote is left alone. Best effort.
    private func cacheInserted(_ r: QueueRecord, sent: JSONValue?, scope: AccountScope) async {
        guard let geometry = r.geometryJson.flatMap({ JSONValue.parse($0) }),
              (try? await db.feature(collectionId: r.collectionId, dataLayerId: r.dataLayerId, layerKey: r.layerKey, globalId: r.globalId)) == nil
        else { return }
        var server: JSONValue?
        if let data = try? await api.featuresByEntity(dataLayerId: r.dataLayerId, layerKey: r.layerKey, collectionId: r.collectionId, globalId: r.globalId),
           let text = String(data: data, encoding: .utf8), case .array(let list)? = JSONValue.parse(text)?["features"] {
            server = list.first
        }
        let props = sent ?? r.propertiesJson.flatMap { JSONValue.parse($0) } ?? .object([:])
        let feature = Self.cachedCopy(globalId: r.globalId, geometry: geometry, sent: props, server: server, userId: scope.userId, now: now())
        let stamp = Self.stamp(now())
        try? await db.insertFeatures([FeatureRecord(collectionId: r.collectionId, dataLayerId: r.dataLayerId, layerKey: r.layerKey,
                                                    globalId: r.globalId, featureJson: feature.jsonString, cachedAt: stamp)])
    }

    /// The cached copy of a sent feature: the server's, or one built from what was sent.
    static func cachedCopy(globalId: String, geometry: JSONValue, sent: JSONValue, server: JSONValue?, userId: String, now: Date) -> JSONValue {
        var base: JSONObject
        if case .object(let o)? = server {
            base = o
        } else {
            var props: JSONObject = [:]
            if case .object(let p) = sent { props = p }
            props["_created_by"] = .string(userId)
            props["_created_at"] = .string(stamp(now))
            base = ["type": .string("Feature"), "id": .string(globalId), "geometry": geometry, "properties": .object(props)]
        }
        var props: JSONObject = [:]
        if case .object(let p)? = base["properties"] { props = p }
        if (props["_global_id"]?.stringValue ?? "").isEmpty { props["_global_id"] = .string(globalId) }
        base["properties"] = .object(props)
        return .object(base)
    }

    static func message(_ code: String, _ params: [String: String]) -> JSONValue {
        .object(["code": .string(code), "params": .object(params.mapValues { .string($0) })])
    }

    static func stamp(_ date: Date) -> String {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.string(from: date)
    }
}
