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
/// Two kinds of file. `kept/` holds the pictures a downloaded collection's forms name: an index beside it
/// (`kept-index.json`, collection id to picture hashes) says which collections need which, and a picture goes only when no
/// entry lists it. `lazy/` holds what a form fetched the first time it showed it, dropped least recently used first once
/// the account is over its cap. A kept picture is never dropped to make room for a lazy one.
///
/// The index is read, changed and written in one step with no suspension in it (the actor is the lock), never across a
/// fetch. It is written to a temporary file and renamed, and an entry is written before its pictures are fetched, so a
/// killed app leaves an entry with a missing file, never a file with no entry. An index that is missing (with kept files
/// present) or cannot be read is never trusted to delete anything: the kept files become lazy ones and the index starts
/// empty.
///
/// The caps: `maxBytes` for one picture, `totalCap` for kept and lazy together, of which `keptCap` may be kept. Fetches run
/// `parallel` at a time. A picture that cannot be had (no connection, refused, too big) is not kept as
/// a failure: the next time the form shows it, it is asked for again.
///
/// `signedIn` reads an address under the portal's API with the signed-in client; `plain` reads any other https address
/// with a session that carries no credentials. Both return nil for any failure.
actor PictureCache: PictureKeeper {
    static let oneMax = 10 * 1024 * 1024
    static let totalCap = 100 * 1024 * 1024

    private let root: URL
    private let account: @Sendable () async -> String?
    private let apiBaseUrl: @Sendable () async -> String?
    private let signedIn: @Sendable (String, Int) async -> Data?
    private let plain: @Sendable (String, Int) async -> Data?
    private let maxBytes: Int
    private let totalCap: Int
    private let keptCap: Int
    /// All of one collection's pictures together get this long to arrive.
    private let keepBudget: TimeInterval
    private let now: @Sendable () -> Date
    private let gate: Gate
    /// Bumped by `clearAll`: a fetch that began before it must not put its picture away afterwards.
    private let generation = Generation()

    init(root: URL, account: @escaping @Sendable () async -> String?, apiBaseUrl: @escaping @Sendable () async -> String?,
         signedIn: @escaping @Sendable (String, Int) async -> Data?, plain: @escaping @Sendable (String, Int) async -> Data?,
         maxBytes: Int = PictureCache.oneMax, totalCap: Int = PictureCache.totalCap, keptCap: Int? = nil, parallel: Int = 4,
         keepBudget: TimeInterval = 60,
         now: @escaping @Sendable () -> Date = { Date() }) {
        self.root = root
        self.account = account
        self.apiBaseUrl = apiBaseUrl
        self.signedIn = signedIn
        self.plain = plain
        self.maxBytes = maxBytes
        self.totalCap = totalCap
        self.keptCap = keptCap ?? totalCap * 4 / 5
        self.keepBudget = keepBudget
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
        let h = Self.hash(url)
        if let held = readHeld(acct, h) { return held }
        let began = generation.value
        await gate.enter()
        let got = await fetch()
        await gate.leave()
        guard let got, !got.isEmpty, got.count <= maxBytes else { return nil }
        // Signed out (or switched account) while it was on its way: show it this once, keep nothing.
        guard generation.value == began, await account() == acct, generation.value == began else { return got }
        // A picture a downloaded collection names that did not arrive then goes where it belongs, when the budget has room.
        let listed = (readIndex(acct) ?? [:]).values.contains { $0.contains(h) }
        let toKept = listed && keptSize(acct) + got.count <= keptCap
        let target = toKept ? keptFile(acct, h) : lazyFile(acct, h)
        if store(target, got) {
            if generation.value != began { try? FileManager.default.removeItem(at: target) } else if !toKept { evictLazy(acct) }
        }
        return got
    }

    private func readHeld(_ acct: String, _ h: String) -> Data? {
        for file in [keptFile(acct, h), lazyFile(acct, h)] {
            if let held = try? Data(contentsOf: file) {
                touch(file)
                return held
            }
        }
        return nil
    }

    /// Writes `data` to `target` atomically (a reader never sees half a picture).
    @discardableResult
    private func store(_ target: URL, _ data: Data) -> Bool {
        try? FileManager.default.createDirectory(at: target.deletingLastPathComponent(), withIntermediateDirectories: true)
        guard (try? data.write(to: target, options: .atomic)) != nil else { return false }
        Self.keepOutOfBackup(root)
        touch(target)
        return true
    }

    private func touch(_ file: URL) {
        try? FileManager.default.setAttributes([.modificationDate: now()], ofItemAtPath: file.path)
    }

    // MARK: the collections' pictures

    func keep(collectionId: String, addresses: [String]) async {
        guard let acct = await account(), let api = await apiBaseUrl() else { return }
        let began = generation.value
        // What to fetch: the resolved address of each picture a phone fetches (a data: picture is in the form itself).
        var wanted: [(hash: String, source: PictureSource)] = []
        for a in addresses {
            let source = PictureAddress.classify(a, apiBaseUrl: api, maxBytes: maxBytes)
            let url: String
            switch source {
            case .portal(let u), .plain(let u): url = u
            default: continue
            }
            let h = Self.hash(url)
            if !wanted.contains(where: { $0.hash == h }) { wanted.append((h, source)) }
        }
        // The entry first, so a kill leaves an entry with a missing file and never a file with no entry. A changed form
        // replaces its entry, and a kept picture no entry lists any more goes. No suspension from here to the fetches.
        guard generation.value == began else { return }
        var index = trustedIndex(acct)
        index[collectionId] = Set(wanted.map { $0.hash })
        writeIndex(acct, index)
        dropUnlisted(acct, index)
        let manager = FileManager.default
        for w in wanted {
            // A lazy copy of a picture this collection needs becomes a kept one.
            let lazy = lazyFile(acct, w.hash), kept = keptFile(acct, w.hash)
            guard manager.fileExists(atPath: lazy.path), !manager.fileExists(atPath: kept.path) else { continue }
            try? manager.createDirectory(at: kept.deletingLastPathComponent(), withIntermediateDirectories: true)
            if (try? manager.moveItem(at: lazy, to: kept)) == nil { try? manager.removeItem(at: lazy) }
        }
        // Then what is not here yet, a few at a time and within the time the whole set gets.
        let missing = wanted.filter { !manager.fileExists(atPath: keptFile(acct, $0.hash).path) }
        // The whole set gets `keepBudget`: at the deadline what is still on its way is cancelled.
        let budget = UInt64(max(0, keepBudget) * 1_000_000_000)
        await withTaskGroup(of: Bool.self) { group in
            group.addTask { try? await Task.sleep(nanoseconds: budget); return false }
            for w in missing {
                group.addTask { await self.fetchAndPutAway(acct, collectionId, w.hash, w.source, began); return true }
            }
            var remaining = missing.count
            while remaining > 0, let finished = await group.next() {
                if finished { remaining -= 1 } else { group.cancelAll() }
            }
            group.cancelAll()
        }
    }

    private func fetchAndPutAway(_ acct: String, _ collectionId: String, _ h: String, _ source: PictureSource,
                                 _ began: Int) async {
        await gate.enter()
        var got: Data?
        if !Task.isCancelled {
            switch source {
            case .portal(let url): got = await signedIn(url, maxBytes)
            case .plain(let url): got = await plain(url, maxBytes)
            default: break
            }
        }
        await gate.leave()
        guard !Task.isCancelled, let got, !got.isEmpty, got.count <= maxBytes else { return }
        guard generation.value == began, await account() == acct, generation.value == began else { return }
        // A collection removed (or whose form changed) while this was on its way must not get its picture written back.
        guard let index = readIndex(acct), index[collectionId]?.contains(h) == true else { return }
        guard keptSize(acct) + got.count <= keptCap else { return }
        let target = keptFile(acct, h)
        if store(target, got), generation.value != began { try? FileManager.default.removeItem(at: target) }
    }

    func forget(collectionId: String, accountKey: String) async {
        let acct = accountKey
        // No suspension from here on.
        guard let index = readIndex(acct) else {
            // Cannot say what is shared, so nothing is deleted: the kept files become lazy ones.
            demoteKept(acct)
            return
        }
        guard index[collectionId] != nil else { return }
        var rest = index
        rest[collectionId] = nil
        writeIndex(acct, rest)
        dropUnlisted(acct, rest)
    }

    // MARK: the index and the kept files (no suspension inside any of these)

    /// The index, or nil when it is missing while kept files exist, or cannot be read. A fresh account's index is empty.
    private func readIndex(_ acct: String) -> [String: Set<String>]? {
        let file = indexFile(acct)
        guard FileManager.default.fileExists(atPath: file.path) else {
            return keptFiles(acct).isEmpty ? [:] : nil
        }
        guard let data = try? Data(contentsOf: file),
              let raw = (try? JSONSerialization.jsonObject(with: data)) as? [String: [String]] else { return nil }
        return raw.mapValues { Set($0) }
    }

    /// The index; an unreadable one is replaced by an empty one after the kept files are made lazy, so nothing is deleted on its say-so.
    private func trustedIndex(_ acct: String) -> [String: Set<String>] {
        if let index = readIndex(acct) { return index }
        demoteKept(acct)
        return [:]
    }

    private func writeIndex(_ acct: String, _ index: [String: Set<String>]) {
        let file = indexFile(acct)
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        let raw = index.mapValues { $0.sorted() }
        guard let data = try? JSONSerialization.data(withJSONObject: raw, options: [.sortedKeys]) else { return }
        try? data.write(to: file, options: .atomic)
        Self.keepOutOfBackup(root)
    }

    /// Deletes the kept files no entry of `index` lists.
    private func dropUnlisted(_ acct: String, _ index: [String: Set<String>]) {
        let listed = index.values.reduce(into: Set<String>()) { $0.formUnion($1) }
        for f in keptFiles(acct) where !listed.contains(f.lastPathComponent) { try? FileManager.default.removeItem(at: f) }
    }

    /// Moves every kept file to `lazy/` and removes the index, so they are only what a form fetched.
    private func demoteKept(_ acct: String) {
        let manager = FileManager.default
        for f in keptFiles(acct) {
            let to = lazyFile(acct, f.lastPathComponent)
            try? manager.createDirectory(at: to.deletingLastPathComponent(), withIntermediateDirectories: true)
            if (try? manager.moveItem(at: f, to: to)) == nil { try? manager.removeItem(at: f) }
        }
        try? manager.removeItem(at: indexFile(acct))
    }

    private func keptFiles(_ acct: String) -> [URL] {
        (try? FileManager.default.contentsOfDirectory(at: keptDir(acct), includingPropertiesForKeys: nil)) ?? []
    }

    private func keptSize(_ acct: String) -> Int {
        keptFiles(acct).reduce(0) { $0 + ((try? FileManager.default.attributesOfItem(atPath: $1.path)[.size]) as? Int ?? 0) }
    }

    /// Drops the least recently used lazy files until kept and lazy together fit the cap.
    private func evictLazy(_ acct: String) {
        let keys: [URLResourceKey] = [.contentModificationDateKey, .fileSizeKey]
        guard let urls = try? FileManager.default.contentsOfDirectory(at: lazyDir(acct), includingPropertiesForKeys: keys) else { return }
        var files = urls.compactMap { u -> (URL, Date, Int)? in
            guard let v = try? u.resourceValues(forKeys: Set(keys)) else { return nil }
            return (u, v.contentModificationDate ?? .distantPast, v.fileSize ?? 0)
        }.sorted { $0.1 < $1.1 }
        var total = files.reduce(0) { $0 + $1.2 } + keptSize(acct)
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

    private func lazyDir(_ acct: String) -> URL { accountDir(acct).appendingPathComponent("lazy", isDirectory: true) }
    private func keptDir(_ acct: String) -> URL { accountDir(acct).appendingPathComponent("kept", isDirectory: true) }
    private func lazyFile(_ acct: String, _ h: String) -> URL { lazyDir(acct).appendingPathComponent(h) }
    private func keptFile(_ acct: String, _ h: String) -> URL { keptDir(acct).appendingPathComponent(h) }
    private func indexFile(_ acct: String) -> URL { accountDir(acct).appendingPathComponent("kept-index.json") }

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
