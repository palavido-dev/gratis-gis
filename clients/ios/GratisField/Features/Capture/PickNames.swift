// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// The names of features picked from the portal's own answer (a feature outside the downloaded area), kept on the phone so
/// a form opened offline can still say which feature was chosen. Only the reference goes to the portal; this is the one
/// place the name is kept, and only the name this person could read when they picked it (or looked it up again later).
///
/// Kept per account in one small file, newest `cap` names per account. A name is dropped when the portal says the person
/// can no longer read the feature, and the whole file when they sign out. Mirrors Android's `PickNames`.
final class PickNames: @unchecked Sendable {
    /// The most names kept for one account.
    static let cap = 500
    static let shared = PickNames(file: defaultFile)

    private static var defaultFile: URL {
        let base = (try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true))
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("pick-names.json")
    }

    private let file: URL
    private let lock = NSLock()

    init(file: URL) { self.file = file }

    private struct Entry: Codable, Equatable {
        var key: String
        var name: String
    }

    /// The name kept for `pick` under `account`, or nil.
    func recall(account: String, pick: PickAnswer.Pick) -> String? {
        lock.lock(); defer { lock.unlock() }
        return load()[account]?.first { $0.key == Self.key(pick) }?.name.nilIfBlank
    }

    /// Keeps `name` for `pick` under `account` (the newest are kept when there are more than `cap`).
    func remember(account: String, pick: PickAnswer.Pick, name: String) {
        guard !account.isEmpty, !pick.itemId.isEmpty, !pick.layerKey.isEmpty, name.nilIfBlank != nil else { return }
        lock.lock(); defer { lock.unlock() }
        var all = load()
        var mine = (all[account] ?? []).filter { $0.key != Self.key(pick) }
        // Newest last: a name picked again moves to the end.
        mine.append(Entry(key: Self.key(pick), name: name))
        if mine.count > Self.cap { mine.removeFirst(mine.count - Self.cap) }
        all[account] = mine
        save(all)
    }

    /// Drops the name kept for `pick` under `account`.
    func forget(account: String, pick: PickAnswer.Pick) {
        lock.lock(); defer { lock.unlock() }
        var all = load()
        guard var mine = all[account], mine.contains(where: { $0.key == Self.key(pick) }) else { return }
        mine.removeAll { $0.key == Self.key(pick) }
        all[account] = mine.isEmpty ? nil : mine
        save(all)
    }

    /// Drops every name (the person signed out).
    func clear() {
        lock.lock(); defer { lock.unlock() }
        try? FileManager.default.removeItem(at: file)
    }

    private static func key(_ p: PickAnswer.Pick) -> String { "\(p.itemId)|\(p.layerKey)|\(p.featureId)" }

    private func load() -> [String: [Entry]] {
        guard let data = try? Data(contentsOf: file), let all = try? JSONDecoder().decode([String: [Entry]].self, from: data) else { return [:] }
        return all
    }

    private func save(_ all: [String: [Entry]]) {
        guard let data = try? JSONEncoder().encode(all) else { return }
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? data.write(to: file, options: .atomic)
    }
}

private extension String {
    var nilIfBlank: String? { trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : self }
}
