// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation
import UIKit

/// A collection's map picture with the credit line the basemap's terms ask to be shown on it.
struct CollectionPicture {
    let image: UIImage
    let attribution: String
}

/// The map pictures on the Collections list, kept on the phone so they show offline. Same rules as Android's
/// `CollectionPreviews`.
///
/// One JPEG per collection under Application Support, with a small note beside it: the portal's ETag for the picture,
/// the credit line, the collection's `updatedAt` and when the portal was last asked. The portal is asked again (with the
/// ETag, so an unchanged picture costs a 304) when the collection's `updatedAt` changed or the last ask is over a day
/// old, because the picture also changes when the map or its basemap does, which leave the collection untouched. A
/// collection the portal could not draw is remembered for only 15 minutes (a portal upgrade, a fixed map or a tile
/// hiccup all end it), and a pull to refresh asks again for every card. Only cards on screen ask
/// (the list is lazy); nothing fetches ahead. The same folder holds the last catalogue's tags and descriptions, so the
/// search still finds by them with no connection.
final class CollectionPreviews: Sendable {
    private let dir: URL
    private static let day: TimeInterval = 24 * 60 * 60
    static let noPicture: TimeInterval = 15 * 60
    private let force = ForceSince()

    /// A pull to refresh: every card asks the portal again, whatever it remembers.
    func refreshRequested(now: Date = Date()) { force.set(now.timeIntervalSince1970) }

    /// When the person last pulled to refresh; a card whose last ask is older than this asks again.
    private final class ForceSince: @unchecked Sendable {
        private let lock = NSLock()
        private var value: TimeInterval = 0
        func get() -> TimeInterval { lock.lock(); defer { lock.unlock() }; return value }
        func set(_ v: TimeInterval) { lock.lock(); defer { lock.unlock() }; value = v }
    }

    init(directory: URL? = nil) {
        dir = directory ?? (FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory).appendingPathComponent("collection-previews", isDirectory: true)
    }

    private func safe(_ id: String) -> String { String(id.filter { $0.isLetter || $0.isNumber || $0 == "-" }) }
    private func imageURL(_ id: String) -> URL { dir.appendingPathComponent(safe(id) + ".jpg") }
    private func noteURL(_ id: String) -> URL { dir.appendingPathComponent(safe(id) + ".note") }
    private var metaURL: URL { dir.appendingPathComponent("catalogue-meta.json") }

    private struct Note: Codable { var etag: String?; var checked: TimeInterval; var updatedAt: String?; var attribution: String }

    private func readNote(_ id: String) -> Note? {
        guard let data = try? Data(contentsOf: noteURL(id)) else { return nil }
        return try? JSONDecoder().decode(Note.self, from: data)
    }

    private func writeNote(_ id: String, _ note: Note) {
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        if let data = try? JSONEncoder().encode(note) { try? data.write(to: noteURL(id), options: .atomic) }
    }

    /// The picture on the phone, or nil.
    func cached(_ id: String) async -> CollectionPicture? {
        let url = imageURL(id)
        let attribution = readNote(id)?.attribution ?? ""
        return await Task.detached(priority: .utility) {
            UIImage(contentsOfFile: url.path).map { CollectionPicture(image: $0, attribution: attribution) }
        }.value
    }

    /// The picture for `item`: the portal is asked when due and `client` is given; otherwise (or when it fails) what is on the phone.
    func load(_ item: CollectionSummary, client: PortalClient?, now: Date = Date()) async -> CollectionPicture? {
        let known = readNote(item.id)
        let ttl = FileManager.default.fileExists(atPath: imageURL(item.id).path) ? Self.day : Self.noPicture
        let due = known == nil || known?.updatedAt != item.updatedAt || now.timeIntervalSince1970 - (known?.checked ?? 0) > ttl
            || (known?.checked ?? 0) < force.get()
        if let client, due {
            // A failed ask (offline, server busy) leaves things as they were; only an answer is stored.
            let hasImage = FileManager.default.fileExists(atPath: imageURL(item.id).path)
            if let answer = try? await client.collectionPreview(id: item.id, etag: hasImage ? known?.etag : nil) {
                try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                let stamp = now.timeIntervalSince1970
                if answer.notModified {
                    writeNote(item.id, Note(etag: known?.etag, checked: stamp, updatedAt: item.updatedAt, attribution: known?.attribution ?? ""))
                } else if let bytes = answer.bytes, UIImage(data: bytes) != nil {
                    try? bytes.write(to: imageURL(item.id), options: .atomic)
                    writeNote(item.id, Note(etag: answer.etag, checked: stamp, updatedAt: item.updatedAt, attribution: answer.attribution))
                } else {
                    try? FileManager.default.removeItem(at: imageURL(item.id))
                    writeNote(item.id, Note(etag: nil, checked: stamp, updatedAt: item.updatedAt, attribution: ""))
                }
            }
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

    private var groupsURL: URL { dir.appendingPathComponent("collection-groups.json") }

    /// Remember the sharing groups of the last catalogue, so the group chips show with no connection.
    func saveGroups(_ groups: [CollectionGroup]) async {
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        if let data = try? JSONEncoder().encode(groups) { try? data.write(to: groupsURL, options: .atomic) }
    }

    func groups() async -> [CollectionGroup] {
        guard let data = try? Data(contentsOf: groupsURL) else { return [] }
        return (try? JSONDecoder().decode([CollectionGroup].self, from: data)) ?? []
    }

    /// Signing out removes the pictures with the rest of the account's local state.
    func clear() { try? FileManager.default.removeItem(at: dir) }
}
