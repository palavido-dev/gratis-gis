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

    /// The sign-in server's text for a disabled user (Keycloak 26.8.2).
    static let userDisabled = "User disabled"

    /// The token endpoint's refusal. Keycloak says exactly `User disabled` for a real disable. Everything else it can say
    /// (an idle or revoked session, "Stale token", a missing offline session) is not a signal. If an upgrade changes the
    /// text this fails safe: nothing is cleared, and a CI check on the real Keycloak catches the change. A deleted person
    /// never shows up here ("Offline user session not found"); deletion is only seen through an API answer carrying
    /// `account_deleted`.
    static func fromRefresh(status: Int, error: String?, description: String?) -> Bool {
        (status == 400 || status == 401) && error == "invalid_grant" &&
            description?.trimmingCharacters(in: .whitespaces).lowercased() == userDisabled.lowercased()
    }
}

/// The first time the portal said an account was removed, and whose account it was.
struct Sighting: Codable, Equatable {
    let at: Date
    let account: String
}

/// Where the first sighting is kept, so it survives the app being closed.
protocol RevocationStore: AnyObject {
    var sighting: Sighting? { get set }
}

final class DefaultsRevocationStore: RevocationStore {
    private let defaults: UserDefaults
    private let key = "app.revocationSighting"
    init(_ defaults: UserDefaults = .standard) { self.defaults = defaults }
    var sighting: Sighting? {
        get { defaults.data(forKey: key).flatMap { try? JSONDecoder().decode(Sighting.self, from: $0) } }
        set {
            if let newValue, let data = try? JSONEncoder().encode(newValue) { defaults.set(data, forKey: key) } else { defaults.removeObject(forKey: key) }
        }
    }
}

/// A signal must be seen twice for the same account, at least ten minutes apart, before the phone acts. The first
/// sighting only records the time and the account. A sighting for another account starts over, and anything that shows
/// the account is fine again, or ends the session (`clear`), forgets it, so a stale sighting can never let a later single
/// signal confirm at once. Mirrors Android `RevocationWatch`.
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

    func signal(account: String) -> Outcome {
        let now = clock()
        // A different account, or a clock that went back, starts a fresh first sighting.
        guard let seen = store.sighting, seen.account == account, now >= seen.at else {
            store.sighting = Sighting(at: now, account: account)
            return .first
        }
        return now.timeIntervalSince(seen.at) >= Self.minGap ? .confirmed : .waiting
    }

    func clear() {
        if store.sighting != nil { store.sighting = nil }
    }
}

/// Unsent work kept on the phone after the portal removed an account, counted for the person. `clearUnsent` is the
/// organization's second switch: when set, the work is wiped once the person had the chance to save it to a file, and at
/// the latest 14 days after `since`.
struct HeldWork: Codable, Equatable, Identifiable {
    let userId: String
    let portal: String
    let portalHost: String
    let since: Date
    let edits: Int
    let drafts: Int
    let photos: Int
    let clearUnsent: Bool
    var dismissed = false

    var id: String { "\(userId)|\(portal)" }
    var any: Bool { edits + drafts + photos > 0 }
    var scope: AccountScope { AccountScope(userId: userId, portal: portal) }
    var until: Date { since.addingTimeInterval(TimeInterval(RevocationWatch.unsentDays) * 86_400) }

    /// Every account's held work on this phone, one entry per account and portal.
    static let key = "app.heldWorkList"
    static func loadAll(_ defaults: UserDefaults) -> [HeldWork] {
        defaults.data(forKey: key).flatMap { try? JSONDecoder().decode([HeldWork].self, from: $0) } ?? []
    }
    static func saveAll(_ list: [HeldWork], _ defaults: UserDefaults) {
        if !list.isEmpty, let data = try? JSONEncoder().encode(list) { defaults.set(data, forKey: key) } else { defaults.removeObject(forKey: key) }
    }
    /// The list with `held` in place of any earlier entry for the same account and portal.
    static func replacing(_ list: [HeldWork], with held: HeldWork) -> [HeldWork] { list.filter { $0.scope != held.scope } + [held] }
    static func removing(_ list: [HeldWork], scope: AccountScope) -> [HeldWork] { list.filter { $0.scope != scope } }
}

/// Written before anything is deleted, and removed once the clear and the held record are saved. If the app is killed in
/// between, the next launch finds this and runs the clear again, which is safe to repeat. Without it a kill would leave
/// part of the data on the phone and the unsent work with no screen. Mirrors Android `ClearingMarker`.
struct ClearingMarker: Codable, Equatable {
    let userId: String
    let portal: String
    let portalHost: String
    let since: Date
    let clearUnsent: Bool

    var scope: AccountScope { AccountScope(userId: userId, portal: portal) }

    static let key = "app.clearing"

    /// Every account still to clear. Stored as a list, and a marker saved by an older version (one object) is read as a
    /// list of one, so a clear cut short by an update is still finished.
    static func loadAll(_ defaults: UserDefaults) -> [ClearingMarker] {
        guard let data = defaults.data(forKey: key) else { return [] }
        if let list = try? JSONDecoder().decode([ClearingMarker].self, from: data) { return list }
        return (try? JSONDecoder().decode(ClearingMarker.self, from: data)).map { [$0] } ?? []
    }

    static func saveAll(_ list: [ClearingMarker], _ defaults: UserDefaults) {
        if !list.isEmpty, let data = try? JSONEncoder().encode(list) { defaults.set(data, forKey: key) } else { defaults.removeObject(forKey: key) }
        defaults.synchronize()
    }

    /// One marker per account: a second revocation of the same account replaces the first, a different account is added.
    static func adding(_ list: [ClearingMarker], _ marker: ClearingMarker) -> [ClearingMarker] {
        list.filter { $0.userId != marker.userId || $0.portal != marker.portal } + [marker]
    }

    /// Only the marker that a clear finished: one added while it ran stays.
    static func removing(_ list: [ClearingMarker], _ marker: ClearingMarker) -> [ClearingMarker] {
        list.filter { $0 != marker }
    }

    static func load(_ defaults: UserDefaults) -> ClearingMarker? { loadAll(defaults).first }
    static func save(_ marker: ClearingMarker?, _ defaults: UserDefaults) { saveAll(marker.map { [$0] } ?? [], defaults) }
}

/// What the phone does once the portal has confirmed that an account was removed. Only that account's copies on that
/// portal are touched. Anything that exists nowhere else (unsent edits, drafts, photos) is held, not cleared, unless the
/// organization also asked for that. Mirrors Android `RevokeClear`.
struct RevokeClear {
    let db: FieldDatabase
    let blobs: BlobStore?
    let supportDir: URL
    /// The app's per-collection locks, so a download still running cannot write an account's data back after the clear.
    let locks: CollectionLocks

    private var removal: CollectionRemoval { CollectionRemoval(db: db, blobs: blobs, supportDir: supportDir, pictures: FormPictures.shared.keeper) }

    /// Clear this account's downloaded layers, features, offline maps and cached collections. A collection with unsent
    /// work keeps only its description (so the work can still be read and later sent); its features and maps go too.
    /// Throws when the database cannot be read or a delete fails: the clear is then incomplete, and the caller keeps the
    /// marker and tries again at the next start. Doing it again is safe, because work that was held is counted again.
    func clearSynced(scope: AccountScope, portalHost: String, clearUnsent: Bool, now: Date) async throws -> HeldWork? {
        var edits = 0, drafts = 0, photos = 0
        for c in try await db.allCollections() where scope.ownsCollection(c) {
            // Under the collection's lock; the count is taken inside it, and work that appeared during the wait is held.
            let counted: RemovalPreview? = try await locks.withLock(c.id) { () async throws -> RemovalPreview? in
                let preview = await removal.preview(scope: scope, collectionId: c.id)
                if !preview.losesWork,
                   (try await removal.removeConfirmed(scope: scope, collectionId: c.id, confirmed: preview)) != .moreToLose { return nil }
                let recount = await removal.preview(scope: scope, collectionId: c.id)
                try await db.deleteFeatures(collectionId: c.id)
                for pkg in try await db.packages(collectionId: c.id) {
                    try await db.deletePackage(collectionId: c.id, areaId: pkg.areaId)
                    try await SharedPackages.releaseIfUnused(db: db, supportDir: supportDir, filePath: pkg.filePath)
                }
                return recount
            }
            guard let counted else { continue }
            edits += counted.unsentEdits
            drafts += counted.drafts
            photos += counted.photos
        }
        // The account's pick lists that no collection it still holds names go too (a held collection keeps its own).
        await PickListRefs.dropUnused(db: db, scope: scope)
        // Recorded tracks are never sent, so there is nothing to hold: they go with the rest of the account's data.
        try await db.deleteTracks(userId: scope.userId, portal: scope.portal)
        let held = HeldWork(userId: scope.userId, portal: scope.portal, portalHost: portalHost, since: now,
                            edits: edits, drafts: drafts, photos: photos, clearUnsent: clearUnsent)
        return held.any ? held : nil
    }

    /// Wipe the held work too (the organization's second switch), after the person saved it or chose Done, or after 14 days.
    /// Returns false when a send was under way for one of the collections: that one is kept, and the caller keeps the held
    /// record so the next launch tries again.
    func clearHeld(_ held: HeldWork) async -> Bool {
        var all = true
        for c in (try? await db.allCollections()) ?? [] where held.scope.ownsCollection(c) {
            let done = try? await locks.withLock(c.id) { try await removal.remove(scope: held.scope, collectionId: c.id) }
            if done != true { all = false }
        }
        if all { await PickListRefs.dropUnused(db: db, scope: held.scope) }
        return all
    }
}
