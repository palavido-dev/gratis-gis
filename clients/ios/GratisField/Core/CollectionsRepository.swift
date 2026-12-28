// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// One collection as the list shows it.
struct CollectionSummary: Identifiable, Equatable {
    let id: String
    let title: String
    var description: String?
    /// True when this account has a downloaded copy on this device.
    let downloaded: Bool
    /// The item's `data` as JSON text, for the fields the list does not model.
    let dataJson: String?
    /// How it opens. From the device's layers for a downloaded copy; from the collection's data alone otherwise.
    var entry: CollectionEntry = .map
    /// True when the layers of this account's copy are on the device (downloaded, or only prepared for live capture).
    var hasLayers = false
    /// False when the owner's tap board has buttons but none of them can add for this person: such a collection opens on the map.
    var tapCanAdd = true
    /// For the search; kept on the device with the last catalogue so it works offline.
    var tags: [String] = []
    /// Which version of the collection the portal last listed; a changed one means its map picture is fetched again.
    var updatedAt: String?

    /// False for a collection that is explicitly mapless (a form-first one); unknown data counts as mapped.
    var hasMap: Bool {
        guard let dataJson, let data = JSONValue.parse(dataJson) else { return true }
        guard let id = data["mapId"]?.stringValue else { return false }
        return !id.isEmpty
    }

    /// A card opens the map when the collection is on the device, or when the portal can be reached (it then draws
    /// live and can be captured into without a download). Otherwise it opens the collection page, where Download is.
    func opensMap(portalReachable: Bool) -> Bool { entry == .map && hasMap && (downloaded || portalReachable) }

    /// True when the owner made Tap mode the default view and the layers are on the device (the buttons need only those, as on Android).
    var opensTap: Bool { hasLayers && tapCanAdd && TapBoard.opensOnTap(dataJson: dataJson) }

    /// How many tap buttons the owner set up; 0 hides the Tap mode button.
    var tapButtonCount: Int { TapBoard.buttons(dataJson: dataJson).count }

    /// The entry the collection's data alone gives (no layers known).
    static func entry(dataJson: String?) -> CollectionEntry {
        CollectionEntryRules.resolve(data: dataJson.flatMap { JSONValue.parse($0) }, layers: [])
    }
}

struct Catalogue: Equatable {
    var collections: [CollectionSummary] = []
    /// The sharing groups the person is in that hold collections, for the group chips.
    var groups: [CollectionGroup] = []
    /// True when the list is the device's own copies because the portal could not be reached.
    var offline = false
    var error: String?
    /// True when the list came from the portal and is known to be the whole of it (nothing past it, nothing skipped).
    var complete = false
    /// True when the portal refused the sign-in (401 or 403), so the person needs to sign in again.
    var authFailed = false
    /// True when a failed refresh kept the last good list (portal rows included) rather than the device's copies.
    var keptLast = false
}

/// The Collections list's data: the portal's catalogue merged with what this
/// account has on the device, with the same rules as Android's `HomeViewModel`.
///
/// - The device's copies are shown first, so a slow or missing network never hides offline work.
/// - Only this account's copies on this portal are shown; another account's stay in the database
///   for when they sign in again.
/// - Portal rows win for title and description; the device supplies `data` when the portal's list
///   omitted it, and a copy the portal no longer lists stays visible (still on the phone).
/// - Sorted by title, case-insensitively.
final class CollectionsRepository {
    private let db: FieldDatabase
    private let scope: () async -> AccountScope?
    private let api: () -> CollectionsAPI?
    private let previews: CollectionPreviews?

    init(db: FieldDatabase, scope: @escaping () async -> AccountScope?, api: @escaping () -> CollectionsAPI?,
         previews: CollectionPreviews? = nil) {
        self.db = db
        self.previews = previews
        self.scope = scope
        self.api = api
    }

    /// Who the list is for, so a list never outlives a change of account.
    func accountKey() async -> String? { await scope().map { "\($0.userId)@\($0.portal)" } }

    /// What is on the device for the signed-in account.
    func local() async -> [CollectionSummary] {
        guard let scope = await scope(), let rows = try? await db.allCollections() else { return [] }
        var out: [CollectionSummary] = []
        for row in rows where scope.ownsCollection(row) {
            var summary = Self.summary(row)
            // Whenever the account holds the collection on the device, downloaded or only prepared for live capture, its
            // layers decide how it opens (as on Android).
            let layers = await CollectionFieldAccess.lowerAdd(db: db, collectionId: row.id, scope: scope,
                                                              layers: (try? await db.layers(collectionId: row.id)) ?? [])
            let links = RelatedLinks.decode(try? await db.form(id: RelatedLinks.key(row.id))) ?? []
            summary.entry = CollectionEntryRules.resolve(data: JSONValue.parse(row.dataJson), layers: layers, links: links)
            summary.hasLayers = !layers.isEmpty
            let board = TapBoard.buttons(dataJson: row.dataJson)
            summary.tapCanAdd = board.isEmpty || board.contains { b in layers.first { $0.dataLayerId == b.dataLayerId && $0.layerKey == b.layerKey }?.addable ?? true }
            out.append(summary)
        }
        return await previews?.withMeta(out) ?? out
    }

    /// Ask the portal, merge with the device, and say what the list should show.
    func refresh() async -> Catalogue {
        if let result = await attempt() { return result }
        // Cancelled: nothing was learned, so fall back to what the device holds.
        return Catalogue(collections: await local(), groups: await previews?.groups() ?? [], offline: false, error: nil)
    }

    /// Like `refresh`, but nil when the request was cancelled (a pull-to-refresh that SwiftUI ended early, a screen
    /// that went away). A cancellation says nothing about the portal, so it is never shown as an error.
    func attempt() async -> Catalogue? {
        let local = await local()
        let remembered = await previews?.groups() ?? []
        guard let api = api() else {
            return Catalogue(collections: local, groups: remembered, offline: !local.isEmpty, error: String(localized: "msg_not_connected"))
        }
        do {
            let answer = try await api.listCollectionsPaged()
            let network = answer.items
            if Task.isCancelled { return nil }
            await previews?.saveMeta(network)
            // The group chips: a failure here only leaves the chips as they were.
            var groups = remembered
            if let fresh = try? await api.collectionGroups() {
                groups = fresh
                await previews?.saveGroups(fresh)
            }
            var fresh = Catalogue(collections: Self.merge(network: network, local: local), groups: groups, offline: false, error: nil)
            fresh.complete = answer.complete
            return fresh
        } catch {
            if Self.isCancellation(error) || Task.isCancelled { return nil }
            var failed = Catalogue(collections: local, groups: remembered, offline: !local.isEmpty, error: AppModel.friendly(error))
            if case PortalError.auth = error { failed.authFailed = true }
            return failed
        }
    }

    static func isCancellation(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        if let e = error as? URLError, e.code == .cancelled { return true }
        return (error as NSError).domain == NSURLErrorDomain && (error as NSError).code == NSURLErrorCancelled
    }

    static func summary(_ row: CollectionRecord) -> CollectionSummary {
        CollectionSummary(id: row.id, title: row.title, description: nil, downloaded: row.downloadedAt != nil, dataJson: row.dataJson,
                          entry: CollectionSummary.entry(dataJson: row.dataJson))
    }

    static func merge(network: [ItemSummary], local: [CollectionSummary]) -> [CollectionSummary] {
        let localById = Dictionary(local.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        var out: [String: CollectionSummary] = [:]
        var order: [String] = []
        for n in network {
            let cached = localById[n.id]
            let dataJson = n.data?.jsonString ?? cached?.dataJson
            // A copy on the device (downloaded or prepared) decides by its layers; none has only the collection's data to go by.
            let entry = cached?.entry ?? CollectionSummary.entry(dataJson: dataJson)
            out[n.id] = CollectionSummary(
                id: n.id, title: n.title, description: n.description,
                downloaded: cached?.downloaded ?? false,
                dataJson: dataJson, entry: entry, hasLayers: cached?.hasLayers ?? false, tags: n.tags ?? [], updatedAt: n.updatedAt)
            order.append(n.id)
        }
        for l in local where out[l.id] == nil {
            out[l.id] = l
            order.append(l.id)
        }
        return order.compactMap { out[$0] }.sorted { $0.title.lowercased() < $1.title.lowercased() }
    }
}

/// What the Collections screen binds to.
@MainActor
final class CollectionsViewModel: ObservableObject {
    @Published private(set) var catalogue = Catalogue()
    @Published private(set) var busy = false
    private var shownFor: String?

    private let repository: CollectionsRepository
    /// The map pictures and the catalogue's tags kept on the device (shared with the repository).
    let previews: CollectionPreviews

    /// Told the whole list after each answer from the portal (not a failed or cut-short one), so saved utility networks
    /// that no collection links to can be dropped.
    var onLiveCatalogue: (([CollectionSummary], Bool) async -> Void)?

    init(repository: CollectionsRepository, previews: CollectionPreviews = CollectionPreviews()) {
        self.repository = repository
        self.previews = previews
    }

    /// Paint the device's copies at once (only when nothing is shown yet), then ask the portal.
    ///
    /// A list that is already on screen is never replaced by something poorer: a cancelled refresh leaves it as it
    /// is, and a failed one keeps it with the "portal could not be reached" notice, so a flaky network or a
    /// pull-to-refresh that is cut short cannot empty the Collections screen. The next pull simply tries again.
    func reload() async {
        guard !busy else { return }
        busy = true
        defer { busy = false }
        // Another account (or none) signed in since the list was built: none of it is theirs.
        let account = await repository.accountKey()
        if account != shownFor { catalogue = Catalogue(); shownFor = account }
        let shown = catalogue
        if shown.collections.isEmpty {
            // Always paint, even an empty list, so a previous account's rows are never left on screen.
            let local = await repository.local()
            catalogue = Catalogue(collections: local, groups: await previews.groups(), offline: false, error: nil)
        }
        guard let fresh = await repository.attempt() else { return }
        catalogue = Self.settle(shown: catalogue, fresh: fresh)
        if fresh.error == nil, !fresh.offline { await onLiveCatalogue?(fresh.collections, fresh.complete) }
    }

    /// What to show once a refresh has answered. A failed refresh keeps the last good list (marked as not live).
    nonisolated static func settle(shown: Catalogue, fresh: Catalogue) -> Catalogue {
        guard fresh.error != nil, !shown.collections.isEmpty else { return fresh }
        var kept = shown
        kept.groups = fresh.groups.isEmpty ? shown.groups : fresh.groups
        // A sign-in the portal refused is not "could not be reached": the list stays, and the error says to sign in.
        kept.offline = !fresh.authFailed
        kept.keptLast = !fresh.authFailed
        kept.error = fresh.authFailed ? fresh.error : nil
        kept.authFailed = fresh.authFailed
        return kept
    }

    /// Re-read the device only, for when a screen above this one changed what is downloaded.
    func refreshLocal() async {
        let local = await repository.local()
        let ids = Set(local.filter(\.downloaded).map(\.id))
        catalogue.collections = catalogue.collections.map { old in
            let fresh = local.first { $0.id == old.id }
            return CollectionSummary(id: old.id, title: old.title, description: old.description, downloaded: ids.contains(old.id),
                                     dataJson: old.dataJson, entry: fresh?.entry ?? old.entry, hasLayers: fresh?.hasLayers ?? old.hasLayers, tags: old.tags, updatedAt: old.updatedAt)
        }
    }

    func collection(id: String) -> CollectionSummary? { catalogue.collections.first { $0.id == id } }
}
