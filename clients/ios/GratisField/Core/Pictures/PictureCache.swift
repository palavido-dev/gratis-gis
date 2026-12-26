// SPDX-License-Identifier: AGPL-3.0-or-later
import CryptoKit
import Foundation

/// The bytes of the pictures a form shows, kept on the phone so they show with no connection. Same rules as Android's
/// `PictureCache`.
///
/// One folder per account (a hash of the portal and the user), so a picture the portal only shows one person is never
/// served to another, and signing out clears it. Each file is named by a hash of the resolved address. A picture is read
/// once and used again until it is dropped; nothing is asked again just because it is old.
///
/// The caps: `maxBytes` for one picture, `totalCap` for an account. Past the total cap the picture used longest ago goes
/// first. Fetches run `parallel` at a time. A picture that cannot be had (no connection, refused, too big) is not kept as
/// a failure: the next time the form shows it, it is asked for again.
///
/// `signedIn` reads an address under the portal's API with the signed-in client; `plain` reads any other https address
/// with a session that carries no credentials. Both return nil for any failure.
actor PictureCache {
    static let oneMax = 10 * 1024 * 1024
    static let totalCap = 100 * 1024 * 1024

    private let root: URL
    private let account: @Sendable () async -> String?
    private let apiBaseUrl: @Sendable () async -> String?
    private let signedIn: @Sendable (String, Int) async -> Data?
    private let plain: @Sendable (String, Int) async -> Data?
    private let maxBytes: Int
    private let totalCap: Int
    private let now: @Sendable () -> Date
    private let gate: Gate
    /// Bumped by `clearAll`: a fetch that began before it must not put its picture away afterwards.
    private let generation = Generation()

    init(root: URL, account: @escaping @Sendable () async -> String?, apiBaseUrl: @escaping @Sendable () async -> String?,
         signedIn: @escaping @Sendable (String, Int) async -> Data?, plain: @escaping @Sendable (String, Int) async -> Data?,
         maxBytes: Int = PictureCache.oneMax, totalCap: Int = PictureCache.totalCap, parallel: Int = 4,
         now: @escaping @Sendable () -> Date = { Date() }) {
        self.root = root
        self.account = account
        self.apiBaseUrl = apiBaseUrl
        self.signedIn = signedIn
        self.plain = plain
        self.maxBytes = maxBytes
        self.totalCap = totalCap
        self.now = now
        self.gate = Gate(parallel)
    }

    /// The picture at `address` as the bytes of an image file, or nil for none (placeholder).
    func bytes(for address: String?) async -> Data? {
        guard let acct = await account(), let api = await apiBaseUrl() else { return nil }
        switch PictureAddress.classify(address, apiBaseUrl: api, maxBytes: maxBytes) {
        case .refused: return nil
        case .inline(let data): return data
        case .portal(let url): return await cached(acct, url) { await self.signedIn(url, self.maxBytes) }
        case .plain(let url): return await cached(acct, url) { await self.plain(url, self.maxBytes) }
        }
    }

    private func cached(_ acct: String, _ url: String, _ fetch: @Sendable () async -> Data?) async -> Data? {
        let file = fileFor(acct, url)
        if let held = try? Data(contentsOf: file) {
            touch(file)
            return held
        }
        let began = generation.value
        await gate.enter()
        let got = await fetch()
        await gate.leave()
        guard let got, !got.isEmpty, got.count <= maxBytes else { return nil }
        // Signed out (or switched account) while it was on its way: show it this once, keep nothing.
        guard generation.value == began, await account() == acct else { return got }
        let dir = file.deletingLastPathComponent()
        let manager = FileManager.default
        try? manager.createDirectory(at: dir, withIntermediateDirectories: true)
        if (try? got.write(to: file, options: .atomic)) != nil {
            Self.keepOutOfBackup(root)
            touch(file)
            evict(dir)
        }
        return got
    }

    private func touch(_ file: URL) {
        try? FileManager.default.setAttributes([.modificationDate: now()], ofItemAtPath: file.path)
    }

    /// Drops the least recently used files of `dir` until the folder fits the cap.
    private func evict(_ dir: URL) {
        let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey]
        guard let urls = try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: keys) else { return }
        var files = urls.compactMap { u -> (URL, Date, Int)? in
            guard let v = try? u.resourceValues(forKeys: Set(keys)) else { return nil }
            return (u, v.contentModificationDate ?? .distantPast, v.fileSize ?? 0)
        }.sorted { $0.1 < $1.1 }
        var total = files.reduce(0) { $0 + $1.2 }
        while total > totalCap, !files.isEmpty {
            let f = files.removeFirst()
            total -= f.2
            try? FileManager.default.removeItem(at: f.0)
        }
    }

    /// Every picture of every account: sign-out and account clearing.
    nonisolated func clearAll() {
        generation.bump()
        try? FileManager.default.removeItem(at: root)
    }

    /// Who the pictures belong to right now, or nil when nobody is signed in.
    func currentAccount() async -> String? { await account() }

    /// The folder of one account.
    nonisolated func accountDir(_ acct: String) -> URL { root.appendingPathComponent(Self.hash(acct).prefix(24).description, isDirectory: true) }

    private func fileFor(_ acct: String, _ url: String) -> URL {
        accountDir(acct).appendingPathComponent("lazy", isDirectory: true).appendingPathComponent(Self.hash(url))
    }

    nonisolated static func hash(_ s: String) -> String {
        SHA256.hash(data: Data(s.utf8)).map { String(format: "%02x", $0) }.joined()
    }

    private static func keepOutOfBackup(_ url: URL) {
        var u = url
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? u.setResourceValues(values)
    }
}

/// At most `n` holders at once; the others wait their turn.
actor Gate {
    private var free: Int
    private var waiting: [CheckedContinuation<Void, Never>] = []
    init(_ n: Int) { free = max(1, n) }
    func enter() async {
        if free > 0 { free -= 1; return }
        await withCheckedContinuation { waiting.append($0) }
    }
    func leave() {
        if waiting.isEmpty { free += 1 } else { waiting.removeFirst().resume() }
    }
}

/// A counter that can be bumped from anywhere, for the picture cache's clear.
final class Generation: @unchecked Sendable {
    private let lock = NSLock()
    private var n = 0
    var value: Int { lock.lock(); defer { lock.unlock() }; return n }
    func bump() { lock.lock(); n += 1; lock.unlock() }
}
