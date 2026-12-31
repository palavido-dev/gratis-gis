// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Where a network's features go: the on-phone engine, or a recorder in tests.
protocol NetworkSink {
    func begin(key: String, config: JSONValue) async throws
    func add(key: String, layer: String, features: [JSONValue]) async throws
    func finish(key: String) async throws
    func unload(key: String) async throws
}

/// Adapts the on-phone engine to the loader, cutting pages into the engine's batch size.
struct EngineSink: NetworkSink {
    let engine: NetworkEngine
    func begin(key: String, config: JSONValue) async throws { try await engine.begin(key: key, config: config) }
    func add(key: String, layer: String, features: [JSONValue]) async throws {
        var start = 0
        while start < features.count {
            let end = min(start + NetworkEngine.batchSize, features.count)
            try await engine.add(key: key, layer: layer, features: Array(features[start..<end]))
            start = end
        }
    }
    func finish(key: String) async throws { try await engine.finish(key: key) }
    func unload(key: String) async throws { try await engine.unload(key: key) }
}

/// The network's settings the screen needs, from the first line of a package.
struct NetworkInfo: Equatable {
    let kind: String
    let pipeLabelField: String?
    let valveLabelField: String?
    let dismissed: [String]
    /// Where the valves live, so a trace can open a valve's record. Nil when the copy predates it.
    var valvesLayer: ValvesLayer? = nil
}

/// The data layer item and layer key a network's valves are kept in.
struct ValvesLayer: Equatable {
    let itemId: String
    let layerKey: String
    /// How a collection names the layer: "item/layerKey".
    var layerId: String { "\(itemId)/\(layerKey)" }
}

/// Where a load's time went, in milliseconds: the download, reading and parsing the saved copy, the engine taking in
/// the features, and the engine building the network (its last step). A load from the copy has no download.
struct LoadTimings: Equatable {
    var downloadMs = 0
    var readMs = 0
    var addMs = 0
    var buildMs = 0
}

enum NetworkLoad: Equatable {
    /// The network is in the engine. `fromCache` is true when it came from the copy on the phone, with no connection used.
    case ready(NetworkInfo, fromCache: Bool)
    /// Over the phone's cap: nothing was kept.
    case tooLarge(limit: Int)
    /// The download stopped early and there is no copy on the phone.
    case unavailable
    /// The portal says this person can no longer open the network (or it is gone). Any copy on the phone was removed.
    case noAccess
    /// The sign-in expired and there is no copy on the phone to work from. A copy, when there is one, is used instead.
    case signIn
}

/// How a package download ended.
enum NetworkPackageResult: Equatable {
    case notModified
    /// The whole package arrived (it ended with its end line); `etag` is its version.
    case done(etag: String?)
    case tooLarge(limit: Int)
    /// The stream stopped before its end line: nothing to keep.
    case incomplete
}

/// Puts a network into the on-phone engine, and keeps a copy of the download on disk so it works with no
/// connection afterwards. The download writes to a temporary file and replaces the copy only when the whole package
/// arrived, so a dropped connection never leaves half a network behind. Same rules as the Android loader.
///
/// `download` is `PortalClient.streamNetworkPackage`: it takes the network id, the ETag of the copy on the phone
/// and a line callback. An actor, so one load runs at a time (the engine holds one network).
actor NetworkPackageLoader {
    typealias Download = (_ id: String, _ etag: String?, _ onLine: (String) async throws -> Void) async throws -> NetworkPackageResult

    private let directory: URL
    private let sink: NetworkSink
    private let download: Download

    /// What the engine holds right now: this id, this version of its copy, so the same copy is never replayed twice.
    private struct Held { let id: String; let stamp: String; let info: NetworkInfo }
    private var held: Held?

    /// The timings of the latest load that fed the engine; nil before one.
    private(set) var timings: LoadTimings?
    private var downloadMs = 0

    private static func ms(since start: ContinuousClock.Instant) -> Int {
        let d = start.duration(to: .now)
        return Int(d.components.seconds * 1000 + d.components.attoseconds / 1_000_000_000_000_000)
    }

    /// An actor runs other calls whenever one waits, so two loads could interleave on the engine's one network and
    /// share the temporary file. This hands the turn on one at a time, in the order they asked.
    private var busy = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    private func exclusive<T>(_ work: () async throws -> T) async rethrows -> T {
        if busy {
            await withCheckedContinuation { waiters.append($0) }
        } else {
            busy = true
        }
        defer { if waiters.isEmpty { busy = false } else { waiters.removeFirst().resume() } }
        return try await work()
    }

    init(directory: URL, sink: NetworkSink, download: @escaping Download) {
        self.directory = directory
        self.sink = sink
        self.download = download
    }

    private func dataURL(_ id: String) -> URL { directory.appendingPathComponent("network-\(Self.safe(id)).ndjson") }
    private func etagURL(_ id: String) -> URL { directory.appendingPathComponent("network-\(Self.safe(id)).etag") }
    private func partURL(_ id: String) -> URL { directory.appendingPathComponent("network-\(Self.safe(id)).part") }

    private static func safe(_ id: String) -> String { String(id.filter { $0.isLetter || $0.isNumber || $0 == "-" }) }

    private func stamp(of url: URL) -> String {
        let attrs = try? FileManager.default.attributesOfItem(atPath: url.path)
        let size = (attrs?[.size] as? NSNumber)?.int64Value ?? 0
        let modified = (attrs?[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
        return "\(size)-\(modified)"
    }

    /// True when a full copy of this network is on the phone.
    func hasCopy(_ id: String) -> Bool { FileManager.default.fileExists(atPath: dataURL(id).path) }

    /// Where the saved copy is, for reading it line by line (to draw it). Nil when there is none.
    func copyURL(_ id: String) -> URL? {
        FileManager.default.fileExists(atPath: dataURL(id).path) ? dataURL(id) : nil
    }

    /// Load from the copy on the phone only, never touching the network. Nil when there is no copy.
    func loadFromCopy(_ id: String) async -> NetworkLoad? { await exclusive { await loadFromCopyLocked(id) } }

    private func loadFromCopyLocked(_ id: String) async -> NetworkLoad? {
        let url = dataURL(id)
        guard FileManager.default.fileExists(atPath: url.path) else { return nil }
        let now = stamp(of: url)
        if let h = held, h.id == id, h.stamp == now { return .ready(h.info, fromCache: true) }
        // The engine's network is undefined from the first begin until the last finish.
        held = nil
        var t = LoadTimings(downloadMs: downloadMs)
        downloadMs = 0
        guard let info = try? await feed(id, from: url, timings: &t) else { return nil }
        held = Held(id: id, stamp: now, info: info)
        timings = t
        return .ready(info, fromCache: true)
    }

    /// Delete the copy on the phone (and its version) for a network that is gone or no longer allowed.
    func forget(_ id: String) async { await exclusive { await forgetLocked(id) } }

    /// Delete every copy this loader keeps. It waits for a network being opened right now, so that one cannot be written back after.
    func forgetAll() async {
        await exclusive {
            for id in self.savedIds() { await self.forgetLocked(id) }
            try? FileManager.default.removeItem(at: self.directory)
        }
    }

    private func forgetLocked(_ id: String) async {
        try? FileManager.default.removeItem(at: dataURL(id))
        try? FileManager.default.removeItem(at: etagURL(id))
        if held?.id == id {
            held = nil
            try? await sink.unload(key: id)
        }
    }

    /// The ids of the networks that have a copy on the phone.
    func savedIds() -> [String] {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
        return names.compactMap { name in
            guard name.hasPrefix("network-"), name.hasSuffix(".ndjson") else { return nil }
            return String(name.dropFirst("network-".count).dropLast(".ndjson".count))
        }
    }

    /// Download (or confirm the copy is current) and load. The download goes to a temporary file only; the engine is
    /// fed from a whole copy on disk, never from a download in progress, so a failure at any point (a 503, a dropped
    /// connection, an expired sign-in) leaves the engine and the copy as they were. With a copy on the phone, any
    /// failure falls back to it.
    /// Throws only `CancellationError`, so a screen that was left can stop the load; every other failure is a result.
    func refresh(_ id: String) async throws -> NetworkLoad { try await exclusive { try await refreshLocked(id) } }

    private func refreshLocked(_ id: String) async throws -> NetworkLoad {
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let temp = partURL(id)
        let copy = dataURL(id)
        let etag: String? = FileManager.default.fileExists(atPath: copy.path)
            ? (try? String(contentsOf: etagURL(id), encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines).nonEmpty
            : nil
        FileManager.default.createFile(atPath: temp.path, contents: nil)
        var result: NetworkPackageResult?
        var sawHeader = false
        downloadMs = 0
        let downloadStart = ContinuousClock.now
        do {
            let handle = try FileHandle(forWritingTo: temp)
            defer { try? handle.close() }
            result = try await download(id, etag) { line in
                if !sawHeader { sawHeader = Self.parseHeader(line) != nil }
                try handle.write(contentsOf: Data((line + "\n").utf8))
            }
            downloadMs = Self.ms(since: downloadStart)
        } catch is CancellationError {
            try? FileManager.default.removeItem(at: temp)
            throw CancellationError()
        } catch let error as URLError where error.code == .cancelled {
            try? FileManager.default.removeItem(at: temp)
            throw CancellationError()
        } catch let error as PortalError {
            try? FileManager.default.removeItem(at: temp)
            if case .auth(let status, _, _) = error {
                // 401 is an expired sign-in: the person still has access, so the saved copy stays. Only 403 means access is gone.
                if status != 401 {
                    await forgetLocked(id)
                    return .noAccess
                }
                return await loadFromCopyLocked(id) ?? .signIn
            }
            if case .notFound = error {
                await forgetLocked(id)
                return .noAccess
            }
            return await fallBack(id)
        } catch {
            result = nil
        }
        switch result {
        case .done(let newEtag):
            guard sawHeader else {
                try? FileManager.default.removeItem(at: temp)
                return await fallBack(id)
            }
            do {
                if FileManager.default.fileExists(atPath: copy.path) {
                    _ = try FileManager.default.replaceItemAt(copy, withItemAt: temp)
                } else {
                    try FileManager.default.moveItem(at: temp, to: copy)
                }
            } catch {
                try? FileManager.default.removeItem(at: temp)
                return await fallBack(id)
            }
            if let newEtag { try? newEtag.write(to: etagURL(id), atomically: true, encoding: .utf8) }
            else { try? FileManager.default.removeItem(at: etagURL(id)) }
            if case .ready(let info, _)? = await loadFromCopyLocked(id) { return .ready(info, fromCache: false) }
            return .unavailable
        case .tooLarge(let limit):
            // The network outgrew the phone's cap: a stale copy would trace an old, different network.
            try? FileManager.default.removeItem(at: temp)
            await forgetLocked(id)
            try? await sink.unload(key: id)
            return .tooLarge(limit: limit)
        default:
            try? FileManager.default.removeItem(at: temp)
            return await fallBack(id)
        }
    }

    private func fallBack(_ id: String) async -> NetworkLoad { await loadFromCopyLocked(id) ?? .unavailable }

    // MARK: - Reading a package

    static func parseHeader(_ line: String) -> NetworkInfo? {
        guard let doc = JSONValue.parse(line), let header = doc["header"], let config = header["config"],
              let kind = config["kind"]?.stringValue else { return nil }
        let labels = header["labelFields"]
        var dismissed: [String] = []
        if case .array(let items)? = header["dismissed"] { dismissed = items.compactMap(\.stringValue) }
        var valves: ValvesLayer?
        if let item = header["valvesLayer"]?["itemId"]?.stringValue, let key = header["valvesLayer"]?["layerKey"]?.stringValue {
            valves = ValvesLayer(itemId: item, layerKey: key)
        }
        return NetworkInfo(kind: kind, pipeLabelField: labels?["pipes"]?.stringValue,
                           valveLabelField: labels?["valves"]?.stringValue, dismissed: dismissed, valvesLayer: valves)
    }

    /// Replay a stored package into the engine, a line at a time. Throws when the package is not whole.
    private func feed(_ id: String, from url: URL, timings: inout LoadTimings) async throws -> NetworkInfo {
        var info: NetworkInfo?
        var first = true
        var finished = false
        var readMs = 0, addMs = 0, buildMs = 0
        do {
            try await NDJSONFile.forEachLine(in: url) { line in
                if first {
                    first = false
                    guard let parsed = Self.parseHeader(line), let config = JSONValue.parse(line)?["header"]?["config"] else { throw PackageError.notWhole }
                    info = parsed
                    try await sink.begin(key: id, config: config)
                    return
                }
                // A line that does not parse is a broken copy, never silently skipped.
                let readStart = ContinuousClock.now
                guard let doc = JSONValue.parse(line) else { throw PackageError.notWhole }
                readMs += Self.ms(since: readStart)
                if case .array(let features)? = doc["features"], let layer = doc["layer"]?.stringValue {
                    let start = ContinuousClock.now
                    try await sink.add(key: id, layer: layer, features: features)
                    addMs += Self.ms(since: start)
                } else if doc["end"] != nil {
                    finished = true
                    let start = ContinuousClock.now
                    try await sink.finish(key: id)
                    buildMs += Self.ms(since: start)
                }
            }
        } catch NDJSONFile.LineError.tooLong {
            throw PackageError.notWhole
        }
        guard finished, let info else { throw PackageError.notWhole }
        timings.readMs = readMs
        timings.addMs = addMs
        timings.buildMs = buildMs
        return info
    }

    private enum PackageError: Error { case notWhole }
}

private extension String {
    var nonEmpty: String? { isEmpty ? nil : self }
}

/// Reads a newline-delimited JSON file in chunks, splitting on the newline byte (0x0A) only. Swift's own line
/// splitting also breaks on U+2028, U+2029 and NEL, which JSON leaves raw inside strings.
enum NDJSONFile {
    enum LineError: Error { case tooLong }

    static let maxLine = 64 * 1024 * 1024

    /// Calls `body` for each non-empty line. Throws `LineError.tooLong` when a line passes `maxLine`.
    static func forEachLine(in url: URL, maxLine: Int = NDJSONFile.maxLine, _ body: (String) async throws -> Void) async throws {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var pending = Data()
        while true {
            let chunk = (try handle.read(upToCount: 1 << 20)) ?? Data()
            if chunk.isEmpty { break }
            pending.append(chunk)
            var start = pending.startIndex
            while let newline = pending[start...].firstIndex(of: 0x0A) {
                if newline > start { try await body(String(decoding: pending[start..<newline], as: UTF8.self)) }
                start = newline + 1
            }
            pending = Data(pending[start...])
            if pending.count > maxLine { throw LineError.tooLong }
        }
        if !pending.isEmpty { try await body(String(decoding: pending, as: UTF8.self)) }
    }
}
