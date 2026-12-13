// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import UIKit

/// The map pictures on the Collections list, kept on the phone so they show offline. Same rules as Android's
/// `CollectionPreviews`.
///
/// One JPEG per collection under Application Support, with a stamp beside it holding the collection's `updatedAt` it was
/// fetched for. A stamp that no longer matches means the collection changed, so the picture is fetched again when there
/// is a connection, and the old one shows until then. A collection the portal could not draw is remembered too (stamp,
/// no picture) so it is not asked again on every visit. The same folder holds the last catalogue's tags and descriptions,
/// so the search still finds by them with no connection.
final class CollectionPreviews: Sendable {
    private let dir: URL

    init(directory: URL? = nil) {
        dir = directory ?? (FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory).appendingPathComponent("collection-previews", isDirectory: true)
    }

    private func safe(_ id: String) -> String { String(id.filter { $0.isLetter || $0.isNumber || $0 == "-" }) }
    private func imageURL(_ id: String) -> URL { dir.appendingPathComponent(safe(id) + ".jpg") }
    private func stampURL(_ id: String) -> URL { dir.appendingPathComponent(safe(id) + ".stamp") }
    private var metaURL: URL { dir.appendingPathComponent("catalogue-meta.json") }

    /// The picture on the phone, or nil.
    func cached(_ id: String) async -> UIImage? {
        let url = imageURL(id)
        return await Task.detached(priority: .utility) { UIImage(contentsOfFile: url.path) }.value
    }

    private func isCurrent(_ item: CollectionSummary) -> Bool {
        guard let want = item.updatedAt else { return false }
        return (try? String(contentsOf: stampURL(item.id), encoding: .utf8)) == want
    }

    /// The picture for `item`: fetched when it is missing or out of date and `client` is given, else what is on the phone.
    func load(_ item: CollectionSummary, client: PortalClient?) async -> UIImage? {
        if let client, !isCurrent(item) {
            // A failed ask (offline, server busy) leaves things as they were; only an answer is stored.
            do {
                let answer = try await client.collectionPreview(id: item.id)
                try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                if let bytes = answer, UIImage(data: bytes) != nil {
                    try? bytes.write(to: imageURL(item.id), options: .atomic)
                } else {
                    try? FileManager.default.removeItem(at: imageURL(item.id))
                }
                if let stamp = item.updatedAt { try? stamp.write(to: stampURL(item.id), atomically: true, encoding: .utf8) }
            } catch {}
        }
        return await cached(item.id)
    }

    private struct Meta: Codable { var d: String; var u: String; var t: [String] }

    /// Remember the tags and descriptions of the catalogue the portal just gave.
    func saveMeta(_ items: [ItemSummary]) async {
        var all: [String: Meta] = [:]
        for i in items { all[i.id] = Meta(d: i.description ?? "", u: i.updatedAt ?? "", t: i.tags ?? []) }
        guard let data = try? JSONEncoder().encode(all) else { return }
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? data.write(to: metaURL, options: .atomic)
    }

    /// Put the remembered tags, description and version back on rows that came from the device only.
    func withMeta(_ items: [CollectionSummary]) async -> [CollectionSummary] {
        guard let data = try? Data(contentsOf: metaURL), let stored = try? JSONDecoder().decode([String: Meta].self, from: data) else {
            return items
        }
        return items.map { item in
            guard let m = stored[item.id] else { return item }
            var out = item
            if out.description == nil, !m.d.isEmpty { out.description = m.d }
            if out.tags.isEmpty { out.tags = m.t }
            if out.updatedAt == nil, !m.u.isEmpty { out.updatedAt = m.u }
            return out
        }
    }

    /// Signing out removes the pictures with the rest of the account's local state.
    func clear() { try? FileManager.default.removeItem(at: dir) }
}
