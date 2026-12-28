// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The phone's utility networks: one on-phone engine and one loader per signed-in account, created when first needed
/// (most people never open a network, so nothing starts until they do). Copies on disk are kept per account, so a
/// second person signing in on the same phone never sees the first one's networks. Same rules as Android's `NetworkHost`.
@MainActor
final class NetworkHost {
    struct Entry: Equatable, Identifiable {
        let id: String
        let title: String
        /// A whole copy of this network is on the phone.
        var saved = false
    }

    struct Listing: Equatable {
        let entries: [Entry]
        /// True when the portal could not be reached and this is the phone's own record.
        let fromPhone: Bool
    }

    private struct Holder {
        let key: String
        let engine: NetworkEngine
        let loader: NetworkPackageLoader
    }

    private let client: () -> PortalClient?
    private let scope: () async -> AccountScope?
    private let root: URL
    private var holder: Holder?
    private var cached: (at: Date, key: String, listing: Listing)?

    private static let listTTL: TimeInterval = 60

    init(client: @escaping () -> PortalClient?, scope: @escaping () async -> AccountScope?, directory: URL? = nil) {
        self.client = client
        self.scope = scope
        self.root = directory ?? (FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory).appendingPathComponent("networks", isDirectory: true)
    }

    static func key(userId: String, portal: String) -> String {
        String((userId + "-" + portal).map { $0.isLetter || $0.isNumber ? $0 : "_" }.suffix(120))
    }

    private func directory(_ key: String) -> URL { root.appendingPathComponent(key, isDirectory: true) }

    /// The loader for the signed-in account. Switching accounts drops the previous engine.
    func loader() async throws -> NetworkPackageLoader {
        guard let s = await scope() else { throw PortalError.auth(status: 401, message: "Not signed in", code: nil) }
        let key = Self.key(userId: s.userId, portal: s.portal)
        if let h = holder, h.key == key { return h.loader }
        // Reading the bundle and compiling the script takes a moment, so it stays off the main thread.
        let engine = try await Task.detached(priority: .userInitiated) { try NetworkEngine.load() }.value
        if let h = holder, h.key == key { return h.loader }
        let portal = client
        let loader = NetworkPackageLoader(directory: directory(key), sink: EngineSink(engine: engine)) { id, etag, onLine in
            guard let c = portal() else { throw PortalError.auth(status: 401, message: "Not signed in", code: nil) }
            return try await c.streamNetworkPackage(id: id, max: NetworkEngine.maxFeatures, etag: etag, onLine: onLine)
        }
        holder = Holder(key: key, engine: engine, loader: loader)
        return loader
    }

    /// The on-phone engine, for tracing once a network is loaded. Nil before the first `loader()` call.
    func engine() -> NetworkEngine? { holder?.engine }

    private func savedIds(_ key: String) -> Set<String> {
        let names = (try? FileManager.default.contentsOfDirectory(atPath: directory(key).path)) ?? []
        return Set(names.compactMap { name in
            guard name.hasPrefix("network-"), name.hasSuffix(".ndjson") else { return nil }
            return String(name.dropFirst("network-".count).dropLast(".ndjson".count))
        })
    }

    /// Delete the saved copies of networks that no collection links to any more, so a network nobody can reach does not
    /// keep tens of megabytes on the phone. Pass every network id the person's collections link to.
    func keepOnly(_ linked: Set<String>) async {
        guard let s = await scope() else { return }
        let stale = await portalSaysGone(Array(savedIds(Self.key(userId: s.userId, portal: s.portal)).filter { !linked.contains($0) }))
        // Only start the engine when there is something to delete.
        if !stale.isEmpty, let loader = try? await loader() { for id in stale { await loader.forget(id) } }
    }

    /// Of these saved networks, the ones the portal itself says are gone (404 or 403 for that one item). Nothing said (no
    /// connection, a 401, a timeout, any other answer) keeps the copy, so a list that was wrong never deletes one.
    private func portalSaysGone(_ ids: [String]) async -> [String] {
        guard let c = client() else { return [] }
        var gone: [String] = []
        for id in ids where await c.itemIsGone(id: id) { gone.append(id) }
        return gone
    }

    /// A network saved on the phone: its id, the name the portal last gave it (the id when none was kept), and the file's size.
    struct SavedCopy: Equatable, Identifiable {
        let id: String
        let title: String
        let bytes: Int64
    }

    /// Every network saved for the signed-in account, largest first, without starting the engine.
    func savedCopies() async -> [SavedCopy] {
        guard let s = await scope() else { return [] }
        let key = Self.key(userId: s.userId, portal: s.portal)
        var titles: [String: String] = [:]
        if let data = try? Data(contentsOf: listFile(key)),
           let rows = (try? JSONSerialization.jsonObject(with: data)) as? [[String: String]] {
            for row in rows { if let id = row["id"], let title = row["title"] { titles[id] = title } }
        }
        let copies = savedIds(key).map { id -> SavedCopy in
            let file = directory(key).appendingPathComponent("network-\(id).ndjson")
            let size = (try? FileManager.default.attributesOfItem(atPath: file.path)[.size] as? NSNumber)?.int64Value ?? 0
            return SavedCopy(id: id, title: titles[id] ?? id, bytes: size)
        }
        return copies.sorted { $0.bytes > $1.bytes }
    }

    /// Delete every saved copy this account has (the organization's clear of a removed account).
    func removeAll(userId: String, portal: String) async {
        let key = Self.key(userId: userId, portal: portal)
        // A network being opened for this account finishes (or fails) first, under the loader's own lock, so it is not written back.
        if let h = holder, h.key == key { await h.loader.forgetAll() }
        if holder?.key == key { holder = nil }
        if cached?.key == key { cached = nil }
        try? FileManager.default.removeItem(at: directory(key))
    }

    /// Delete one saved copy by hand (the person asked). Nothing else is touched.
    func removeCopy(_ id: String) async {
        if let loader = try? await loader() { await loader.forget(id) }
    }

    /// The networks this person can open. Kept for a minute so going back to the list does not ask again.
    func list(fresh: Bool = false) async -> Listing {
        guard let s = await scope() else { return Listing(entries: [], fromPhone: true) }
        let key = Self.key(userId: s.userId, portal: s.portal)
        if !fresh, let c = cached, c.key == key, Date().timeIntervalSince(c.at) < Self.listTTL { return c.listing }
        let listing = await listUncached(key: key)
        // Only a real answer from the portal is kept; the phone's own record is asked for again next time.
        if !listing.fromPhone { cached = (Date(), key, listing) }
        return listing
    }

    private func listFile(_ key: String) -> URL { directory(key).appendingPathComponent("list.json") }

    private func listUncached(key: String) async -> Listing {
        let saved = savedIds(key)
        if let c = client(), let answer = try? await c.listNetworks() {
            let items = answer.items
            let online = items.map { Entry(id: $0.id, title: $0.title, saved: saved.contains($0.id)) }
            // A network that is gone from the portal's list is gone for this person: its saved copy goes too. A full page
            // may be only part of the list, so the sweep waits for a list that is clearly whole.
            if answer.whole {
                let live = Set(items.map(\.id))
                let stale = await portalSaysGone(Array(saved.filter { !live.contains($0) }))
                // Only start the engine when there is something to delete.
                if !stale.isEmpty, let loader = try? await loader() { for id in stale { await loader.forget(id) } }
            }
            try? FileManager.default.createDirectory(at: directory(key), withIntermediateDirectories: true)
            let record = online.map { ["id": $0.id, "title": $0.title] }
            if let data = try? JSONSerialization.data(withJSONObject: record) { try? data.write(to: listFile(key), options: .atomic) }
            return Listing(entries: online, fromPhone: false)
        }
        var remembered: [Entry] = []
        if let data = try? Data(contentsOf: listFile(key)),
           let rows = (try? JSONSerialization.jsonObject(with: data)) as? [[String: String]] {
            remembered = rows.compactMap { row in
                guard let id = row["id"] else { return nil }
                return Entry(id: id, title: row["title"] ?? id, saved: saved.contains(id))
            }
        }
        return Listing(entries: remembered.filter(\.saved), fromPhone: true)
    }
}
