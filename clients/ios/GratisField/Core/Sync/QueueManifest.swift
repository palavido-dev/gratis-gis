// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The body of `POST /api/field/queue-manifest` (Android `QueueManifest`): per downloaded collection, what is waiting in
/// the queue, as metadata only, so an admin sees this phone under Admin > Field queues. The record payloads (attribute
/// values and geometry) never go in it. It lists the signed-in account's rows on this portal and nothing another account
/// left on the same phone, because the server files the beacon under the caller.
enum QueueManifest {
    /// Per collection, so the body stays small on a stuck queue. The server has its own cap.
    static let maxRecordsPerCollection = 200

    static func build(deviceFingerprint: String, scope: AccountScope, collections: [CollectionRecord], queue: [QueueRecord],
                      storageUsage: Int64? = nil, userAgent: String?) -> JSONValue {
        var entries: [JSONValue] = []
        for c in collections.filter({ scope.ownsCollection($0) }).sorted(by: { $0.id < $1.id }) {
            let rows = queue
                .filter { $0.collectionId == c.id && scope.ownsQueueRow($0) && $0.syncStatus != "synced" }
                .sorted { $0.queuedAt < $1.queuedAt }
                .prefix(maxRecordsPerCollection)
            entries.append(.object([
                "dataCollectionId": .string(c.id),
                "cachedAt": c.downloadedAt.map { .string($0) } ?? .null,
                "queuedRecords": .array(rows.map(record)),
            ]))
        }
        var body: JSONObject = ["deviceFingerprint": .string(deviceFingerprint), "manifest": .array(entries)]
        if let storageUsage { body["storageUsage"] = .number(Double(storageUsage)) }
        if let userAgent, !userAgent.isEmpty { body["userAgent"] = .string(String(userAgent.prefix(512))) }
        return .object(body)
    }

    private static func record(_ row: QueueRecord) -> JSONValue {
        var out: JSONObject = [
            "id": .string(row.id), "op": .string(row.op), "layerId": .string(row.dataLayerId), "queuedAt": .string(row.queuedAt),
            // A row mid-flight is still owed to the server, so it reads as pending; a refusal is its own state, so the admin
            // can tell "offline" from "the server said no and a person has to look".
            "status": .string(row.syncStatus == "failed" || row.syncStatus == "rejected" ? row.syncStatus : "pending"),
        ]
        // The reason as a code, not a sentence: the admin reading it may not share the worker's language.
        if let text = row.failureJson, let reason = JSONValue.parse(text), case .object = reason { out["lastError"] = reason }
        if let attempts = row.retryCount { out["attempts"] = .number(Double(attempts)) }
        return .object(out)
    }

    /// Bytes the app keeps in its support folder (packages, photos, the database), as Android's `storageUsage`.
    static func storageUsage(_ dir: URL) -> Int64 {
        let keys: [URLResourceKey] = [.totalFileAllocatedSizeKey, .fileSizeKey]
        guard let walk = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: keys) else { return 0 }
        var total: Int64 = 0
        for case let url as URL in walk {
            let v = try? url.resourceValues(forKeys: Set(keys))
            total += Int64(v?.totalFileAllocatedSize ?? v?.fileSize ?? 0)
        }
        return total
    }

    /// A random id for this install, so the admin can tell one person's two devices apart. Derived from nothing about the
    /// phone; it goes with an uninstall.
    static func deviceFingerprint(_ defaults: UserDefaults = .standard) -> String {
        let key = "app.device.fingerprint"
        if let have = defaults.string(forKey: key), have.count >= 8 { return have }
        let made = UUID().uuidString
        defaults.set(made, forKey: key)
        return made
    }
}

/// How long to wait before an automatic retry after a send pass that left rows behind: 30 s, doubling, as Android's
/// WorkManager backoff (`DrainScheduler`). Capped at 5 hours, WorkManager's own limit.
enum RetryBackoff {
    static let firstSeconds: TimeInterval = 30
    static let capSeconds: TimeInterval = 5 * 3600

    /// `attempt` counts from 0 for the first retry after a pass.
    static func delay(attempt: Int) -> TimeInterval {
        min(firstSeconds * pow(2, Double(max(0, min(attempt, 20)))), capSeconds)
    }
}
