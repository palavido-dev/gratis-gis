// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import OSLog

/// What the app knows about itself and the device. The app fills it in.
struct DiagnosticsInfo: Equatable {
    var appVersion: String
    var engineVersion: Int?
    var osRelease: String
    var device: String
    var locale: String
    var portalHost: String?
    var online: Bool
}

/// The "Share diagnostics" file (Android `Diagnostics`): no analytics and no crash service, so a person who has a problem
/// sends this one text file themselves. It says how the app and the device are doing and what is waiting to send. It never
/// holds what a person collected: no feature values, no places, no photo names, no account name and no token.
enum Diagnostics {
    /// How many files stay in the diagnostics folder; older ones are removed when a new one is written.
    static let keepFiles = 3

    static func report(info: DiagnosticsInfo, now: Date, storage: StorageReport, collectionCount: Int,
                       queue: [QueueRecord], blobs: [BlobRecord], log: [String]) -> String {
        func size(_ bytes: Int64) -> String { StorageModel.formatBytes(bytes, locale: Locale(identifier: "en_US_POSIX")) }
        var out: [String] = []
        out.append("GratisGIS Field diagnostics")
        out.append("Made: \(ISO8601DateFormatter().string(from: now))")
        out.append("")
        out.append("App: \(info.appVersion)")
        out.append("Form engine: \(info.engineVersion.map(String.init) ?? "not loaded")")
        out.append("iOS: \(info.osRelease)")
        out.append("Device: \(info.device)")
        out.append("Language: \(info.locale)")
        out.append("Portal: \(info.portalHost ?? "none")")
        out.append("Network: \(info.online ? "online" : "offline")")
        out.append("")
        out.append("Collections on this device: \(collectionCount)")
        out.append("Storage: \(size(storage.totalBytes)) total")
        out.append("  offline maps \(size(storage.mapsBytes))")
        out.append("  data \(size(storage.dataBytes + storage.schemaBytes))")
        out.append("  not yet sent \(size(storage.unsentBytes))")
        out.append("  other accounts \(size(storage.otherBytes))")
        out.append(storage.leftover.map { "  leftover files (named by nothing): \($0.count), \(size($0.bytes))" } ?? "  leftover files: not counted")
        out.append("")
        out.append("Queue (\(queue.count) rows)")
        for (status, rows) in Dictionary(grouping: queue, by: \.syncStatus).sorted(by: { $0.key < $1.key }) {
            out.append("  \(status): \(rows.count)")
        }
        if let oldest = queue.map(\.queuedAt).min() { out.append("  oldest queued: \(oldest)") }
        let codes = Dictionary(grouping: queue.compactMap { failureCode($0.failureJson) }, by: { $0 }).mapValues(\.count)
        if !codes.isEmpty {
            out.append("  why rows were refused or failed:")
            for (code, n) in codes.sorted(by: { $0.key < $1.key }) { out.append("    \(code): \(n)") }
        }
        out.append("Files waiting to upload: \(blobs.count)")
        for (state, rows) in Dictionary(grouping: blobs, by: \.state).sorted(by: { $0.key < $1.key }) {
            out.append("  \(state): \(rows.count)")
        }
        out.append("")
        out.append("Recent app log (\(log.count) lines)")
        out.append(contentsOf: log.map(redact))
        return out.joined(separator: "\n") + "\n"
    }

    /// The machine code of a stored failure (`sync.conflict`), or nil.
    static func failureCode(_ failureJson: String?) -> String? {
        failureJson.flatMap { JSONValue.parse($0) }?["code"]?.stringValue
    }

    /// A log line with anything that looks like a credential taken out.
    static func redact(_ line: String) -> String {
        let steps: [(String, String)] = [
            (#"(?i)bearer\s+[A-Za-z0-9._~+/=-]+"#, "Bearer [removed]"),
            (#"(?i)(access_token|refresh_token|id_token|code|client_secret)=[^&\s"]+"#, "$1=[removed]"),
            (#"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*"#, "[token removed]"),
            // A URL's query string can carry names, ids or search text; the path is enough to diagnose.
            (#"(https?://[^\s?"]+)\?[^\s"]*"#, "$1?[query removed]"),
            (#"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}"#, "[email removed]"),
            (#"(?i)[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}"#, "[id removed]"),
        ]
        var text = line
        for (pattern, replacement) in steps {
            text = text.replacingOccurrences(of: pattern, with: replacement, options: .regularExpression)
        }
        return text
    }

    /// Writes `text` to a new file in `dir` and drops all but the newest `keepFiles`.
    static func write(dir: URL, text: String, now: Date) throws -> URL {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(identifier: "UTC")
        f.dateFormat = "yyyyMMdd-HHmmss"
        let prefix = "gratisgis-field-diagnostics-"
        let url = dir.appendingPathComponent("\(prefix)\(f.string(from: now)).txt")
        try text.write(to: url, atomically: true, encoding: .utf8)
        let names = ((try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []).filter { $0.hasPrefix(prefix) }.sorted(by: >)
        for old in names.dropFirst(keepFiles) { try? FileManager.default.removeItem(at: dir.appendingPathComponent(old)) }
        return url
    }

    /// The app's own recent log lines (the system log keeps only this process's, filtered to this app's subsystem).
    static func recentLog(maxLines: Int) -> [String] {
        guard let store = try? OSLogStore(scope: .currentProcessIdentifier) else { return [] }
        let start = store.position(date: Date().addingTimeInterval(-3600))
        let entries = (try? store.getEntries(at: start)) ?? AnySequence([])
        let lines = entries.compactMap { $0 as? OSLogEntryLog }
            .filter { $0.subsystem == "org.gratisgis.field" }
            .map { "\(ISO8601DateFormatter().string(from: $0.date)) [\($0.category)] \($0.composedMessage)" }
        return Array(lines.suffix(maxLines))
    }
}
