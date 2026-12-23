// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What counts as the portal saying "this account was removed". Only two things count: an API answer carrying the
/// code `account_disabled` or `account_deleted`, and the sign-in server refusing a refresh because the user is
/// disabled. Nothing else is a signal: an expired or idled-out session, a session signed out everywhere, no network, a
/// timeout, a 5xx, a 429, a 401 without the code, or a changed address. Those never lead to clearing anything.
/// Mirrors Android `RevocationSignal`.
enum RevocationSignal {
    private static let codes: Set<String> = ["account_disabled", "account_deleted"]

    static func fromApi(status: Int, code: String?) -> Bool {
        (status == 401 || status == 403) && code.map(codes.contains) == true
    }

    /// The token endpoint's refusal. The description must say the user is disabled; "session not active" and the like are not.
    static func fromRefresh(status: Int, error: String?, description: String?) -> Bool {
        (status == 400 || status == 401) && error == "invalid_grant" && (description?.lowercased().contains("disabled") ?? false)
    }
}

/// Where the first sighting is kept, so it survives the app being closed.
protocol RevocationStore: AnyObject {
    var firstSeenAt: Date? { get set }
}

final class DefaultsRevocationStore: RevocationStore {
    private let defaults: UserDefaults
    private let key = "app.revocationFirstSeen"
    init(_ defaults: UserDefaults = .standard) { self.defaults = defaults }
    var firstSeenAt: Date? {
        get { defaults.object(forKey: key) as? Date }
        set { if let newValue { defaults.set(newValue, forKey: key) } else { defaults.removeObject(forKey: key) } }
    }
}

/// A signal must be seen twice, at least ten minutes apart, before the phone acts. The first sighting only records the
/// time. Anything that shows the account is fine again (`clear`) forgets it. Mirrors Android `RevocationWatch`.
final class RevocationWatch: @unchecked Sendable {
    enum Outcome: Equatable { case first, waiting, confirmed }

    static let minGap: TimeInterval = 10 * 60
    /// Days the held unsent work is kept when the organization asked to clear it too, unless the person finishes first.
    static let unsentDays = 14

    private let store: RevocationStore
    private let clock: () -> Date
    init(store: RevocationStore, clock: @escaping () -> Date = Date.init) {
        self.store = store
        self.clock = clock
    }

    var pending: Bool { store.firstSeenAt != nil }

    func signal() -> Outcome {
        guard let first = store.firstSeenAt else {
            store.firstSeenAt = clock()
            return .first
        }
        return clock().timeIntervalSince(first) >= Self.minGap ? .confirmed : .waiting
    }

    func clear() {
        if store.firstSeenAt != nil { store.firstSeenAt = nil }
    }
}

/// Unsent work kept on the phone after the portal removed an account, counted for the person. `clearUnsent` is the
/// organization's second switch: when set, the work is wiped once the person had the chance to save it to a file, and at
/// the latest 14 days after `since`.
struct HeldWork: Codable, Equatable {
    let userId: String
    let portal: String
    let portalHost: String
    let since: Date
    let edits: Int
    let drafts: Int
    let photos: Int
    let clearUnsent: Bool
    var dismissed = false

    var any: Bool { edits + drafts + photos > 0 }
    var scope: AccountScope { AccountScope(userId: userId, portal: portal) }
    var until: Date { since.addingTimeInterval(TimeInterval(RevocationWatch.unsentDays) * 86_400) }

    static let key = "app.heldWork"
    static func load(_ defaults: UserDefaults) -> HeldWork? {
        defaults.data(forKey: key).flatMap { try? JSONDecoder().decode(HeldWork.self, from: $0) }
    }
    static func save(_ held: HeldWork?, _ defaults: UserDefaults) {
        if let held, let data = try? JSONEncoder().encode(held) { defaults.set(data, forKey: key) } else { defaults.removeObject(forKey: key) }
    }
}

/// What the phone does once the portal has confirmed that an account was removed. Only that account's copies on that
/// portal are touched. Anything that exists nowhere else (unsent edits, drafts, photos) is held, not cleared, unless the
/// organization also asked for that. Mirrors Android `RevokeClear`.
struct RevokeClear {
    let db: FieldDatabase
    let blobs: BlobStore?
    let supportDir: URL

    private var removal: CollectionRemoval { CollectionRemoval(db: db, blobs: blobs, supportDir: supportDir) }

    /// Clear this account's downloaded layers, features, offline maps and cached collections. A collection with unsent
    /// work keeps only its description (so the work can still be read and later sent); its features and maps go too.
    func clearSynced(scope: AccountScope, portalHost: String, clearUnsent: Bool, now: Date) async -> HeldWork? {
        var edits = 0, drafts = 0, photos = 0
        for c in (try? await db.allCollections()) ?? [] where scope.ownsCollection(c) {
            let preview = await removal.preview(scope: scope, collectionId: c.id)
            if !preview.losesWork {
                _ = try? await removal.remove(scope: scope, collectionId: c.id)
                continue
            }
            edits += preview.unsentEdits
            drafts += preview.drafts
            photos += preview.photos
            try? await db.deleteFeatures(collectionId: c.id)
            for pkg in (try? await db.packages(collectionId: c.id)) ?? [] {
                try? await db.deletePackage(collectionId: c.id, areaId: pkg.areaId)
                try? await SharedPackages.releaseIfUnused(db: db, supportDir: supportDir, filePath: pkg.filePath)
            }
        }
        let held = HeldWork(userId: scope.userId, portal: scope.portal, portalHost: portalHost, since: now,
                            edits: edits, drafts: drafts, photos: photos, clearUnsent: clearUnsent)
        return held.any ? held : nil
    }

    /// Wipe the held work too (the organization's second switch), after the person saved it or chose Done, or after 14 days.
    func clearHeld(_ held: HeldWork) async {
        for c in (try? await db.allCollections()) ?? [] where held.scope.ownsCollection(c) {
            _ = try? await removal.remove(scope: held.scope, collectionId: c.id)
        }
    }
}
