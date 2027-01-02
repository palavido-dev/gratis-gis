// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import Foundation
import os
import SwiftUI
import UIKit

/// What the sign-in screen and the root view need: the portal address, whether
/// someone is signed in, and the one action that does the whole flow. Mirrors
/// the sign-in half of Android's `HomeViewModel`.
@MainActor
final class AppModel: ObservableObject {
    @Published var portalUrl: String
    /// True when the organization fixes the portal address: the box is then read-only and links to other portals are refused.
    @Published private(set) var portalLocked = false
    /// Unsent work held after the portal removed accounts, one entry per account. The sign-in screen shows it until the person is done with it.
    @Published private(set) var heldWorks: [HeldWork] = []
    /// Set while a managed address is waiting for unsent work on the old portal to go out. The root view shows a blocking notice.
    @Published private(set) var pendingSwitch: PendingSwitch?
    /// Unsent work filed under another address that the current one accepts, waiting for the person's answer.
    @Published var addressOffer: AddressMove.Offer?
    /// Work the person left under an earlier address, for the quiet line in the Outbox.
    @Published var addressWaiting: AddressMove.Waiting?
    /// Records whose unfinished edit exists in two versions, one made at an earlier address. Both are kept.
    @Published var addressOtherVersion: AddressMove.OtherVersions?
    var addressLooking = false
    struct PendingSwitch: Equatable {
        let newHost: String
        let oldHost: String
        let waiting: Int
        let drafts: Int
        let unreachable: Bool
        let needsSignIn: Bool
        /// The person closed the notice. It comes back on the next return to the app.
        var dismissed = false
        /// The "switch anyway" confirmation is up.
        var confirming = false
    }
    private var switchHosts: (new: String, old: String) = ("", "")
    /// The old portal, as the database keys its rows: unsent work for any account on it is what holds the switch.
    private var switchPortalKey: String?
    /// The account that owns the waiting work, so a copy can be saved even when nobody is signed in.
    private var switchScope: AccountScope?
    private var managedSwitch: ManagedSwitch?
    @Published private(set) var busy = false
    @Published private(set) var error: String?
    @Published private(set) var portal: PortalInfo?
    /// Portals signed in to before on this phone, newest first.
    @Published private(set) var savedPortals: [SavedPortal] = []
    @Published private(set) var signedInAs: String?
    /// Who is signed in by the stable account id (not the login name, which an admin can rename): the key that rebuilds the screens for another person.
    @Published private(set) var signedInSubject: String?
    @Published private(set) var isSignedIn = false
    /// True until the stored session has been read, so the sign-in screen does not flash for a returning user.
    @Published private(set) var isRestoring = true
    /// A collection link or QR code waiting for sign-in or for the list to load (#1815).
    @Published private(set) var pendingLink: CollectionLink?

    /// True while the outbox is sending, and a counter that moves each time a pass finished, so a screen can read again.
    @Published private(set) var syncing = false
    @Published private(set) var syncGeneration = 0
    /// The record saved last, for the Undo bar. Cleared when the bar goes away.
    @Published var lastCapture: LastCapture?
    /// A short notice about something that happened after its form was left (a recording that could not be added).
    @Published var lateNotice: String?
    /// A one-line confirmation shown for a few seconds over whatever screen the person lands on ("Draft saved").
    @Published private(set) var notice: String?
    private var noticeTask: Task<Void, Never>?

    /// Say `text` for a few seconds, and announce it to VoiceOver (a note that only appears is invisible to it).
    func showNotice(_ text: String) {
        notice = text
        noticeTask?.cancel()
        noticeTask = Task { [weak self] in
            // The form is closing as this is called, and the change of focus would cut the announcement off: wait for it.
            try? await Task.sleep(nanoseconds: 500_000_000)
            if Task.isCancelled { return }
            UIAccessibility.post(notification: .announcement, argument: text)
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            if !Task.isCancelled { self?.notice = nil }
        }
    }
    /// The record Undo took back last, so a screen that lists what was just captured can drop it.
    @Published var undoneGlobalId: String?
    var drainRunning = false
    /// The wait before the next automatic retry of rows that did not go, and how many in a row have waited (see RetryBackoff).
    var retryTask: Task<Void, Never>?
    var retryAttempt = 0
    var drainAgain = false
    /// Set when the press that asked for another pass was a person's: the repeat then ignores the retry backoff too.
    var drainAgainManual = false
    /// The "how records are sent" setting (see SendPolicy), kept here so every caller of `syncSoon` obeys it.
    @Published var sendMinutes = SendPolicy.immediate
    /// When the last pass ended, and the timer waiting for the next one in the "every N minutes" mode.
    var lastPassEnd: Date?
    var delayedSync: Task<Void, Never>?

    let auth: AuthSession
    let database: FieldDatabase
    /// The collection whose map should carry on a saved half-drawn shape as soon as it opens (set when Resume is tapped on another).
    var resumeShapeFor: String?
    /// The bytes of captured files, next to the database.
    /// Nil only when the app's own folder cannot be made, which already stops the app on the storage error screen:
    /// photos never fall back to a temporary folder the system may empty.
    private(set) lazy var blobStore: BlobStore? = (try? FieldDatabase.supportDirectory()).map { BlobStore(supportDir: $0, db: database) }
    /// The device position, shared by every screen that places or navigates.
    let location = LocationService()
    /// The Bluetooth receiver, when the person picked one. It feeds `location`, so capture, streaming and the map read
    /// its fix without knowing which source it came from. Nothing connects until something holds the location.
    private(set) lazy var gnss = ExternalGnssSource(
        store: DefaultsReceiverStore(),
        transport: { _ in BleUartTransport() },
        decoder: { [weak self] in
            guard let self else { throw CancellationError() }
            if self.engine == nil { self.engine = try FieldEngine.load() }
            guard let engine = self.engine else { throw CancellationError() }
            return EngineNmeaDecoder(engine: engine)
        })
    /// Set when the on-device database could not be opened. The app then blocks instead of
    /// quietly using memory, because from the download slice on that would lose data.
    let storageError: String?
    /// Nil until a portal is known. Rebuilt when the portal changes.
    private(set) var client: PortalClient?

    /// Asks the portal for a pick list a form needs and the phone does not hold. nil answer: it could not be had now.
    /// Not asked at all when the phone knows it has no route.
    var pickListFetcher: (String) async -> PickListRefs.Fetched? {
        { [weak self] id in
            guard let self, self.pickListNet.online, let item = try? await self.client?.getItem(id: id) else { return nil }
            return PickListRefs.Fetched(type: item.type, data: item.data)
        }
    }
    private let pickListNet = ConnectivityMonitor()
    /// The utility networks of the signed-in account. Nothing starts until a network is opened.
    private(set) lazy var networks = NetworkHost(client: { [weak self] in self?.client }, scope: { [weak self] in await self?.accountScope() })
    func setSyncing(_ on: Bool) { syncing = on }
    func bumpSyncGeneration() { syncGeneration += 1 }

    /// A download of any kind finished: an open map reads its collection again, so the Live chip turns to Offline copy.
    func mapsShouldReload() async { await MainActor.run { bumpSyncGeneration() } }
    private let web: WebAuthenticating
    let defaults: UserDefaults
    private let session: URLSession

    private enum Key {
        static let portalUrl = "app.portalUrl"
        static let portalInfo = "app.portalInfo"
        static let lastManagedPortal = "app.lastManagedPortal"
        /// Whose screens, hidden layers and map positions are on this phone. Only a completed sign-in or an explicit sign-out changes it,
        /// not a session that dies (the person may be walking a line), and it survives a restart in between.
        static let lastPerson = "app.lastPersonSubject"
        /// The portal's last word on voice and track logs, kept apart so a refresh can update just this.
        static let fieldPolicy = "app.fieldPolicy"
    }

    /// What this phone may do with voice and track logs right now: the portal's setting, made stricter by managed config.
    @Published private(set) var fieldPolicy = FieldPolicy.default

    /// Works out the policy from what is stored on the phone (the last portal answer and the managed limits), so it holds
    /// with no signal, and hands it to voice and the track log. Cheap; called at launch, on return and after a refresh.
    /// Turning track logging off stops a recording in progress and keeps every recorded track until it is sent.
    func applyFieldPolicy() {
        let stored = defaults.data(forKey: Key.fieldPolicy).flatMap { try? JSONDecoder().decode(FieldPolicyWire.self, from: $0) }
        let effective = FieldPolicy.fromPortal(stored ?? portal?.fieldPolicy).stricter(than: managed().fieldLimits)
        fieldPolicy = effective
        VoicePolicy.allowed = effective.voiceAllowed
        trackLog.setAllowed(effective.trackLogs)
    }

    /// Remembers what the portal just said, then applies it. Used at sign-in and after each refresh online.
    private func rememberFieldPolicy(_ info: PortalInfo) {
        if let data = try? JSONEncoder().encode(info.fieldPolicy ?? FieldPolicyWire()) { defaults.set(data, forKey: Key.fieldPolicy) }
        applyFieldPolicy()
    }

    /// Asks the portal again, so a changed setting arrives on the next refresh online and not only at the next sign-in.
    /// A portal that cannot be reached changes nothing: the last known policy stays. A portal that predates the setting sends none, and the phone goes back to on, as before.
    func refreshFieldPolicy() async {
        guard !portalUrl.isEmpty, let info = try? await PortalDiscovery.discover(portalUrl: portalUrl, session: session) else { return }
        // The portal's version is read again with its policy: an upgraded or downgraded portal is noticed without a sign-in.
        if let stored = portal {
            let updated = stored.withVersion(of: info)
            if updated != stored {
                portal = updated
                if let data = try? JSONEncoder().encode(updated) { defaults.set(data, forKey: Key.portalInfo) }
            }
        }
        rememberFieldPolicy(info)
    }

    init(auth: AuthSession, web: WebAuthenticating, defaults: UserDefaults = .standard, session: URLSession = PortalClient.noCacheSession,
         database: FieldDatabase? = nil, storageError: String? = nil, managed: @escaping () -> ManagedConfig = { ManagedConfig.current() }) {
        self.managed = managed
        self.auth = auth
        // In memory only for tests; when the disk fails, storageError blocks the app (see RootView).
        self.database = database ?? (try! FieldDatabase())
        self.storageError = storageError
        self.web = web
        self.defaults = defaults
        self.session = session
        portalUrl = defaults.string(forKey: Key.portalUrl) ?? ""
        portal = defaults.data(forKey: Key.portalInfo).flatMap { try? JSONDecoder().decode(PortalInfo.self, from: $0) }
        savedPortals = SavedPortals.load(defaults)
        heldWorks = HeldWork.loadAll(defaults)
        Task { [weak self] in await auth.setRevocationHandler { await self?.accountRevoked() } }
        Task { [weak self] in
            await auth.setProviderSignInEndedHandler { await MainActor.run { self?.error = String(localized: "signin_provider_ended") } }
        }
        if let portal { connect(to: portal) }
        location.attach(external: gnss)
        applyManagedConfig()
        applyFieldPolicy()
        // Pick lists saved under one key for everyone who used the phone go to the people who downloaded their collections.
        // Every read of a pick list waits for this; it runs off the main thread.
        let db = self.database
        db.pickListsMigrated = Task.detached { await PickListRefs.migrate(db: db) }
    }

    private let managed: () -> ManagedConfig

    /// False when the organization's device management turned gallery copies off (`allow_gallery_copy`).
    var galleryCopyAllowed: Bool { managed().allowGalleryCopy }

    /// Apply the address device management pushed. With a lock, this phone only ever talks to that portal: a different
    /// one that was signed in is signed out (its tokens go; copies and unsent work stay on the phone under their own
    /// account, so a changed address never clears anything). Without a lock, the address only pre-fills the box, once
    /// per value the organization sets, so a person's own edit afterwards is kept. Safe to call again on every return
    /// to the app.
    func applyManagedConfig(reopen: Bool = true) {
        let cfg = managed()
        guard let target = cfg.portalUrl else { portalLocked = false; return }
        let different = !cfg.isManagedPortal(portalUrl)
        if cfg.locked, different {
            if managedSwitch != nil {
                recheckSwitch(reopen: reopen)
            } else {
                // Decided by the work on the phone, not by being signed in: an expired session, or a restart while a switch is
                // held, must not move the phone past unsent work nobody was told about. The old address stays in settings until
                // the switch happens, so a restart finds the same state and holds again.
                beginManagedSwitch(to: target)
            }
        } else if !cfg.locked, different, !isSignedIn, defaults.string(forKey: Key.lastManagedPortal) != target {
            portalUrl = target
            portal = nil
            defaults.removeObject(forKey: Key.portalInfo)
            defaults.removeObject(forKey: Key.fieldPolicy)
            defaults.set(target, forKey: Key.portalUrl)
        }
        defaults.set(target, forKey: Key.lastManagedPortal)
        portalLocked = cfg.locked
    }

    private func moveToManaged(_ target: String) {
        portalUrl = target
        portal = nil
        defaults.removeObject(forKey: Key.portalInfo)
        defaults.removeObject(forKey: Key.fieldPolicy)
        defaults.set(target, forKey: Key.portalUrl)
        savedPortals = []
        pendingLink = nil
        pendingSwitch = nil
    }

    /// The lock arrived while signed in to another portal. Sign out first, then move, but only once nothing is waiting for
    /// the old portal, or the person says to switch anyway. The notice can be closed and comes back on each return.
    private func beginManagedSwitch(to target: String) {
        guard managedSwitch == nil else { return }
        let oldHost = URL(string: portalUrl)?.host ?? portalUrl
        let newHost = URL(string: target)?.host ?? target
        switchHosts = (newHost, oldHost)
        switchPortalKey = portal.map { AccountScope.portalKey($0.api.baseUrl) }
        Task {
            let ms = ManagedSwitch(
                counts: { [weak self] in await self?.unsentForSwitch() ?? ManagedUnsent(waiting: 0, drafts: 0) },
                sendNow: { [weak self] in
                    guard let self else { return .failed }
                    let r = await self.syncOutbox(manual: true)
                    if await !self.auth.isSignedIn { return .needsSignIn }
                    return r == nil ? .failed : .sent
                },
                doSwitch: { [weak self] in
                    guard let self else { return }
                    if self.isSignedIn { await self.signOut() }
                    self.moveToManaged(target)
                    self.managedSwitch = nil
                })
            managedSwitch = ms
            showSwitch(await ms.apply(), reopen: true)
        }
    }

    private func recheckSwitch(reopen: Bool) {
        guard let ms = managedSwitch else { return }
        Task { showSwitch(await ms.apply(), reopen: reopen) }
    }

    func sendNowForSwitch() {
        guard let ms = managedSwitch else { return }
        Task { showSwitch(await ms.sendAndRetry(), reopen: false) }
    }

    func dismissSwitchNotice() { pendingSwitch?.dismissed = true; pendingSwitch?.confirming = false }
    func askSwitchAnyway() { pendingSwitch?.confirming = true }
    func cancelSwitchAnyway() { pendingSwitch?.confirming = false }

    /// The person confirmed. Signs out and switches; nothing is deleted and the work stays under the old account.
    func switchAnyway() {
        guard let ms = managedSwitch else { return }
        Task { showSwitch(await ms.switchAnyway(), reopen: false) }
    }

    /// The old sign-in expired: sign in again to the old portal, allowed only so the waiting work can go out.
    func signInAgainForSwitch() {
        dismissSwitchNotice()
        Task { await signIn() }
    }

    /// The outbox used to save a copy of the unsent work (the same rescue file as the Outbox screen).
    func makeSwitchOutboxViewModel() -> OutboxViewModel {
        return OutboxViewModel(db: database, blobs: blobStore, scope: { [weak self] in
            if let s = await self?.accountScope() { return s }
            return self?.switchScope
        }, sync: { _ in nil })
    }

    private func showSwitch(_ state: ManagedSwitch.State, reopen: Bool) {
        switch state {
        case .switched:
            pendingSwitch = nil
        case .held(let c, let unreachable, let needsSignIn):
            let old = pendingSwitch
            pendingSwitch = PendingSwitch(newHost: switchHosts.new, oldHost: switchHosts.old, waiting: c.waiting, drafts: c.drafts,
                                          unreachable: unreachable, needsSignIn: needsSignIn || !isSignedIn,
                                          dismissed: reopen ? false : (old?.dismissed ?? false), confirming: old?.confirming ?? false)
        }
    }

    /// What is still on the phone for the old portal, for any account on it: changes waiting (edits, photos) and unfinished forms.
    private func unsentForSwitch() async -> ManagedUnsent {
        guard let key = switchPortalKey else { return ManagedUnsent(waiting: 0, drafts: 0) }
        var ids = Set((try? await database.collectionIdsWithWork()) ?? [])
        for c in ((try? await database.allCollections()) ?? []) { ids.insert(c.id) }
        var edits = 0, drafts = 0
        var queuedKeys = Set<String>(), photoKeys = Set<String>()
        var owner: String?
        let sendable: Set<String> = [BlobStates.pending, BlobStates.uploading, BlobStates.failed, BlobStates.insertSent]
        for id in ids {
            let rows = ((try? await database.queuedRows(collectionId: id)) ?? []).filter { $0.portal == key }
            edits += rows.count
            for r in rows { queuedKeys.insert("\(r.dataLayerId)|\(r.layerKey)|\(r.globalId.lowercased())"); owner = owner ?? r.ownerUserId }
            for b in ((try? await database.blobs(collectionId: id)) ?? []) where b.portal == key && sendable.contains(b.state) {
                photoKeys.insert("\(b.dataLayerId)|\(b.layerKey)|\(b.globalId.lowercased())")
            }
            let ds = ((try? await database.drafts(collectionId: id)) ?? []).filter { $0.portal == key }
            drafts += ds.count
            for d in ds { owner = owner ?? d.ownerUserId }
        }
        // A sent record whose photos still wait counts once; a record still queued is already counted as its row.
        let photos = photoKeys.subtracting(queuedKeys).count
        switchScope = owner.map { AccountScope(userId: $0, portal: key) }
        return ManagedUnsent(waiting: edits + photos, drafts: drafts)
    }

    private func rememberPortal(username: String?) {
        savedPortals = SavedPortals.remember(savedPortals, url: portalUrl, name: portal?.name, username: username, now: Date().timeIntervalSince1970)
        SavedPortals.save(savedPortals, defaults)
    }

    func forgetPortal(_ p: SavedPortal) {
        savedPortals = SavedPortals.forget(savedPortals, url: p.url)
        SavedPortals.save(savedPortals, defaults)
    }

    /// Sign in at a saved portal (from the sign-in screen).
    func signIn(to p: SavedPortal) async {
        setPortalUrl(p.url)
        await signIn()
    }

    /// Sign out of this portal and start the sign-in at `p`. This phone's copies and queued edits for each account are kept.
    func switchPortal(to p: SavedPortal) async {
        guard !portalLocked else { return }
        await signOut()
        await signIn(to: p)
    }

    /// Point the client at a portal. Called with the cached portal at launch and again after discovery.
    func connect(to info: PortalInfo) {
        client = PortalClient(apiBaseUrl: info.api.baseUrl, tokens: auth, session: session)
        PortalTileAuth.setApiBase(client?.apiBaseUrl)
        FormPictures.shared.attach(client: client, scope: { [weak self] in await self?.accountScope() })
    }

    /// The signed-in user and the portal they signed in to, or nil when signed out.
    func accountScope() async -> AccountScope? {
        guard let sub = await auth.currentTokens?.subject, let base = portal?.api.baseUrl else { return nil }
        return AccountScope(userId: sub, portal: base)
    }

    func makeCollectionsViewModel() -> CollectionsViewModel {
        let previews = CollectionPreviews()
        let model = CollectionsViewModel(repository: CollectionsRepository(
            db: database,
            scope: { [weak self] in await self?.accountScope() },
            api: { [weak self] in self?.client },
            previews: previews), previews: previews)
        model.onLiveCatalogue = { [weak self] collections, whole in
            // A list that may be missing collections (it stopped short, or moved while it was read) must not drop anything:
            // saved networks go only when the list is known to be whole. A failed load never reaches here.
            guard let self, whole else { return }
            await self.networks.keepOnly(Set(collections.compactMap { CollectionNetwork.id(dataJson: $0.dataJson) }))
        }
        return model
    }

    private var downloadModels: [String: DownloadModel] = [:]
    private var phoneAreaModels: [String: PhoneAreaViewModel] = [:]
    let collectionLocks = CollectionLocks()
    /// True while a clear of the accounts to clear is running (tests wait on it).
    private(set) var clearRunning = false
    var engine: FieldEngine?

    /// The download state for one collection, kept so a run survives leaving its page.
    func downloadModel(for collectionId: String) -> DownloadModel {
        if let existing = downloadModels[collectionId] { return existing }
        let model = DownloadModel(
            collectionId: collectionId, db: database,
            scope: { [weak self] in await self?.accountScope() },
            run: { [weak self] id, onProgress in
                guard let self else { throw CancellationError() }
                let done = try await self.runDownload(collectionId: id, onProgress: onProgress)
                await self.mapsShouldReload()
                return done
            })
        downloadModels[collectionId] = model
        return model
    }

    /// The "Download this area" sheet's state for one collection, kept so a run survives closing the sheet.
    func phoneAreaModel(for collectionId: String) -> PhoneAreaViewModel {
        if let existing = phoneAreaModels[collectionId] { return existing }
        let model = PhoneAreaViewModel(
            estimate: { [weak self] box, maxZoom in
                guard let client = self?.client else { throw PortalError.server(status: 0, message: String(localized: "msg_not_connected")) }
                return try await client.estimateOffline(collectionId: collectionId, bbox: box, maxZoom: maxZoom)
            },
            run: { [weak self] request, onPhase, onBytes, onPrepared in
                guard let self else { throw CancellationError() }
                let saved = try await self.runPhoneAreaDownload(collectionId: collectionId, request: request, onPhase: onPhase, onBytes: onBytes, onPrepared: onPrepared)
                // An open map reads the collection again, so its Live chip turns to Offline copy at once.
                await self.mapsShouldReload()
                return saved
            },
            recordCount: { [weak self] in
                guard let self else { return nil }
                return try? await self.database.featureCount(collectionId: collectionId)
            })
        phoneAreaModels[collectionId] = model
        return model
    }

    /// The records for the person's box, then the map for it, under the collection's lock and a background task.
    private func runPhoneAreaDownload(collectionId: String, request: PhoneAreaRequest, onPhase: @escaping (PhoneAreaPhase) -> Void,
                                      onBytes: @escaping (Int64, Int64?) -> Void,
                                      onPrepared: @escaping (Int?, Int?) -> Void) async throws -> Int {
        guard let client, let scope = await accountScope() else { throw DownloadFailure(code: .notConnected) }
        if engine == nil { engine = try FieldEngine.load() }
        guard let engine else { throw CancellationError() }
        let supportDir = try FieldDatabase.supportDirectory()
        let layerCodes = DownloadRules.sendsLayerCodes(portal?.version)
        let downloader = OfflineDownloader(
            api: client, db: self.database, supportDir: supportDir,
            schemaHash: { try await engine.schemaHash(fields: $0) },
            deltaNext: { try await engine.callJSON("sync.deltaNext", $0) },
            pictures: FormPictures.shared.keeper, portalSendsLayerCodes: layerCodes)
        // The lock and the background task cover the records only. The wait for the portal to build the map can take
        // minutes and must not hold up a refresh of the collection (Android does not lock the wait either).
        onPhase(.records)
        try await collectionLocks.withLock(collectionId) {
            let end = self.beginBackgroundWork("phone-area-download")
            defer { end() }
            let item = try await client.getItem(id: collectionId)
            try await downloader.download(item, scope: scope, clipBox: request.box, onProgress: { _ in })
        }
        // A background task keeps the map download going if the person leaves the app; no lock, so refreshes are not held up.
        let endMap = self.beginBackgroundWork("phone-area-map")
        defer { endMap() }
        do {
            return try await downloader.downloadPersonalArea(
                collectionId: collectionId, name: request.name, bbox: request.box, maxZoom: request.maxZoom,
                basemapIds: request.basemapIds, imageryName: String(localized: "dl_imagery"),
                onPreparing: { onPhase(.preparing) },
                onBytes: { received, total in onPhase(.map); onBytes(received, total) },
                onMap: { reused in onPhase(reused ? .reused : .fetched) },
                onPrepared: onPrepared,
                onImageryFailed: { onPhase(.imageryFailed($0)) })
        } catch let failure as DownloadFailure {
            throw failure.withRecordsSaved()
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            // The records arrived; only the map step failed (a dropped connection, say).
            throw DownloadFailure(code: .mapFailed, detail: AppModel.describe(error), recordsSaved: true)
        }
    }

    private func runDownload(collectionId: String, onProgress: @escaping (DownloadProgress) -> Void) async throws -> DownloadProgress {
        guard let client, let scope = await accountScope() else { throw PortalError.server(status: 0, message: String(localized: "msg_not_connected")) }
        if engine == nil { engine = try FieldEngine.load() }
        guard let engine else { throw CancellationError() }
        let supportDir = try FieldDatabase.supportDirectory()
        let layerCodes = DownloadRules.sendsLayerCodes(portal?.version)
        // One run at a time per collection: an area's package download writes the same folder.
        let asked = Date()
        return try await collectionLocks.withLock(collectionId) {
            MapOpenLog.note("download: lock for \(collectionId) held after waiting \(MapOpenLog.ms(since: asked)) ms")
            defer { MapOpenLog.note("download: lock for \(collectionId) released after \(MapOpenLog.ms(since: asked)) ms") }
            let end = self.beginBackgroundWork("collection-download")
            defer { end() }
            let item = try await client.getItem(id: collectionId)
            let downloader = OfflineDownloader(
                api: client, db: self.database, supportDir: supportDir,
                schemaHash: { try await engine.schemaHash(fields: $0) },
                deltaNext: { try await engine.callJSON("sync.deltaNext", $0) },
            pictures: FormPictures.shared.keeper, portalSendsLayerCodes: layerCodes)
            return try await downloader.download(item, scope: scope, onProgress: onProgress)
        }
    }

    /// The access token for a portal map tile request (Android `MapTileAuth`). Whether a URL is the portal's is decided by `PortalTileAuth`.
    /// Not tied to the main thread, and within a 5 second budget (see `TileTokenBudget`), so tiles never wait on either.
    nonisolated func tileToken() async -> String? {
        let auth = self.auth
        return await TileTokenBudget.token(seconds: 5, fresh: { await auth.accessToken() }, fallback: { await auth.currentAccessToken() })
    }

    /// Live capture's provisioning: the layers, forms and pick lists of a collection that is not on the device, so it can be
    /// captured into without a download. Nothing is fetched when this account already holds the collection. Waits for any
    /// download or area package of the same collection (same lock). Returns false when it could not be done.
    @discardableResult
    func provision(collectionId: String) async -> Bool {
        await provisionOutcome(collectionId: collectionId) == nil
    }

    /// [provision], saying why when it could not be done (nil when it was).
    func provisionOutcome(collectionId: String) async -> FormFetchProblem? {
        guard let client, let scope = await accountScope() else { return .signIn }
        if let stored = try? await database.collection(id: collectionId), scope.ownsCollection(stored) {
            // In the background: a weak signal must not hold the map back. The link shows from the next open.
            if stored.downloadedAt == nil { Task { await self.refreshNetworkLink(stored, client: client) } }
            return nil
        }
        if engine == nil { engine = try? FieldEngine.load() }
        guard let engine, let supportDir = try? FieldDatabase.supportDirectory() else { return .other }
        let layerCodes = DownloadRules.sendsLayerCodes(portal?.version)
        do {
            let asked = Date()
            try await collectionLocks.withLock(collectionId) {
                MapOpenLog.note("provision: lock for \(collectionId) held after waiting \(MapOpenLog.ms(since: asked)) ms")
                // A download that held the lock may have stored it.
                if let stored = try? await self.database.collection(id: collectionId), scope.ownsCollection(stored) { return }
                let end = self.beginBackgroundWork("collection-provision")
                defer { end() }
                let item = try await client.getItem(id: collectionId)
                MapOpenLog.note("provision: collection item read (\(MapOpenLog.ms(since: asked)) ms)")
                let downloader = OfflineDownloader(
                    api: client, db: self.database, supportDir: supportDir,
                    schemaHash: { try await engine.schemaHash(fields: $0) },
                    deltaNext: { try await engine.callJSON("sync.deltaNext", $0) },
            pictures: FormPictures.shared.keeper, portalSendsLayerCodes: layerCodes)
                _ = try await downloader.download(item, scope: scope, schemasOnly: true) { _ in }
                MapOpenLog.note("provision: schemas stored (\(MapOpenLog.ms(since: asked)) ms)")
            }
            return nil
        } catch {
            MapOpenLog.note("provision: failed: \(error)")
            LiveOpenNote.shared.note(error)
            return FormFetchProblem(error)
        }
    }

    /// A live collection kept from before an owner linked a network (or unlinked it) learns the change here, so Trace shows
    /// on the map without a download. One small read; a failure leaves the stored link as it was.
    private func refreshNetworkLink(_ stored: CollectionRecord, client: PortalClient) async {
        guard let item = try? await client.getItem(id: stored.id),
              case .object(let fresh)? = item.data,
              case .object(var data)? = JSONValue.parse(stored.dataJson) else { return }
        let now = fresh["networkId"] ?? .null
        if data["networkId"] == now || (data["networkId"] == nil && now == .null) { return }
        data["networkId"] = now
        var record = stored
        record.dataJson = JSONValue.object(data).jsonString
        try? await database.upsert(record)
    }

    /// What a form-first collection's start screen shows: the tables a new record can go on, and this account's records
    /// waiting to send.
    func startInfo(collectionId: String) async -> StartInfo {
        guard let scope = await accountScope() else { return StartInfo() }
        let layers = await CollectionFieldAccess.lowerAdd(db: database, collectionId: collectionId, scope: scope,
                                                          layers: (try? await database.layers(collectionId: collectionId)) ?? [])
        let links = RelatedLinks.decode(try? await database.form(id: RelatedLinks.key(collectionId))) ?? []
        let rows = ((try? await database.queuedRows(collectionId: collectionId)) ?? []).filter { scope.ownsQueueRow($0) }
        let waiting = rows.map { row in
            StartInfo.Waiting(id: row.id, layerLabel: layers.first { $0.dataLayerId == row.dataLayerId && $0.layerKey == row.layerKey }?.label,
                              status: OutboxStatus(row.syncStatus), queuedAt: row.queuedAt)
        }
        let refused = ((try? await database.blobs(scope: scope)) ?? [])
            .filter { $0.collectionId == collectionId && $0.fieldKey != nil && $0.state == BlobStates.rejected }.count
        return StartInfo(targets: CollectionEntryRules.formTargets(layers, links: links), hasLayers: !layers.isEmpty,
                         canAdd: layers.isEmpty || layers.contains { $0.addable }, refusedPhotos: refused, waiting: waiting)
    }

    /// Scan to find: the features of a collection that carry a scanned code.
    func findAsset(collectionId: String, code: String, online: Bool) async -> LookupResult {
        var names: [String: String] = [:]
        for layer in await Self.titledLayers(database, makeMapRepository(), collectionId) { names["\(layer.dataLayerId)/\(layer.layerKey)"] = layer.label }
        let search: AssetLookup.LiveSearch? = client.map { c in
            { dataLayerId, layerKey, code, fields, collectionId in
                try await c.findByCode(dataLayerId: dataLayerId, layerKey: layerKey, code: code, fields: fields, collectionId: collectionId)
            }
        }
        return await AssetLookup.find(db: database, scope: await accountScope(), collectionId: collectionId, scanned: code, online: online,
                                      layerNames: names, search: search)
    }

    /// The rows of Saved today and My submissions for a collection: this phone's own saves since a time, each with where it
    /// is on its way to the portal.
    func recentLoader() -> RecentLoader {
        let db = database
        let repo = makeMapRepository()
        return { [weak self] collectionId, since in
            guard let self, let scope = await self.accountScope() else { return [] }
            let stamp = SubmissionRecord.stamp(since)
            let saved = (try? await db.submissions(collectionId: collectionId, since: stamp)) ?? []
            let queue = (try? await db.queuedRows(collectionId: collectionId)) ?? []
            let blobs = (try? await db.blobs(collectionId: collectionId)) ?? []
            let layers = await Self.titledLayers(db, repo, collectionId)
            let labels = Dictionary(layers.map { ("\($0.dataLayerId)/\($0.layerKey)", $0.label) }, uniquingKeysWith: { a, _ in a })
            var rows = RecentModel.rows(saved: saved, queue: queue, blobs: blobs, labels: labels, scope: scope, since: since)
            // The map's layer looks from the copy saved on the phone, so the symbols work offline.
            let specs = await repo.layerSpecs(collectionId: collectionId)
            let choiceLabels = await ChoiceLabels.forLayers(specs, layers: layers, db: db, scope: scope)
            for i in rows.indices {
                let r = rows[i]
                let spec = specs[r.layerId]
                if r.op == "delete" { rows[i].symbol = spec.map { RecordSymbols.plain($0) }; continue }
                guard let record = await self.loadRecord(collectionId: collectionId, layerId: r.layerId, globalId: r.globalId, remote: false, layers: layers) else {
                    rows[i].symbol = spec.map { RecordSymbols.plain($0) }
                    continue
                }
                let props = record.properties?.objectValue ?? [:]
                rows[i].title = FeatureDetails.title(properties: props, order: FeatureDetails.order(fieldsJson: record.layer.fieldsJson, properties: props))
                rows[i].symbol = spec.map { RecordSymbols.of($0, props, labels: choiceLabels[r.layerId] ?? [:]) }
            }
            return rows
        }
    }

    /// What the map needs to add features: the receiver, the engine-backed rules, and each collection's layers
    /// that take a new feature. Nil only when the engine bundle cannot be read.
    /// A feature as the phone can read it now: the cached or (for a collection kept live) fetched copy with what is
    /// queued for it laid over, so a pending edit shows and a pending insert still reads. Nil when it is nowhere.
    struct LoadedRecord {
        let layer: LayerRecord
        /// The id the copy holds it under: the tap's own, unless the lookup had to find it another way.
        let globalId: String
        let properties: JSONValue?
        let geometry: JSONValue?
        /// Something is waiting in the outbox for it.
        let queued: Bool
        /// `_observation_id` of the copy read, the base for an edit or delete. Nil for one only in the outbox.
        let observationId: String?
        /// This account's own insert of it is still in the outbox (waiting or refused): the portal has never had it.
        var onlyOnPhone = false
        /// The portal refused this account's insert of it: it can only be discarded (a refused insert is never sent again).
        var refused = false
    }

    /// This account's unsent writes (not deletes) of one feature. Another account's rows on the same phone are left out.
    nonisolated static func ownEdits(_ rows: [QueueRecord], of globalId: String, dataLayerId: String, layerKey: String, account: AccountScope?) -> [QueueRecord] {
        guard let account else { return [] }
        return rows.filter {
            $0.globalId == globalId && $0.dataLayerId == dataLayerId && $0.layerKey == layerKey && $0.op != "delete" && account.ownsQueueRow($0)
        }
    }

    /// This account's unsent inserts that hold a string equal to the parent's id: its children, found without the related
    /// links (which may not be cached). Whatever was added under an unsent parent is unsent itself.
    nonisolated static func unsentChildren(of parentId: String, in rows: [QueueRecord], scope: AccountScope) -> [QueueRecord] {
        let key = RelatedLinks.normalizeKey(parentId)
        return rows.filter { row in
            guard row.op == "insert", row.globalId != parentId, scope.ownsQueueRow(row),
                  let props = row.propertiesJson.flatMap({ JSONValue.parse($0) })?.objectValue else { return false }
            return props.values.contains { if case .string(let v) = $0 { return RelatedLinks.normalizeKey(v) == key } else { return false } }
        }
    }

    /// The layer a found copy belongs to, or `fallback` when that layer is not on the device.
    nonisolated static func layer(of found: FeatureRecord, in layers: [LayerRecord], else fallback: LayerRecord) -> LayerRecord {
        layers.first { $0.dataLayerId == found.dataLayerId && $0.layerKey == found.layerKey } ?? fallback
    }

    /// The portal's related summary for a record of a collection that is not downloaded, or nil offline or when it does not
    /// answer. It returns at most 20 records per table; the count is the whole.
    private func fetchLiveRelated(collectionId: String, parent: LoadedRecord) async -> JSONValue? {
        guard let client else { return nil }
        let layer = parent.layer
        return await MapRepository.withTimeout(MapRepository.fetchTimeout) {
            try await client.getRelated(dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, globalId: parent.globalId, latest: 20,
                                        collectionId: collectionId)
        }
    }

    /// The related tables under a record, each with its records read from the copy and the unsent inserts, newest first.
    func relatedCards(collectionId: String, parent: LoadedRecord) async -> [RelatedCard] {
        let db = database
        guard let links = RelatedLinks.decode(try? await db.form(id: RelatedLinks.key(collectionId))) else { return [] }
        let children = RelatedLinks.childrenOf(links, dataLayerId: parent.layer.dataLayerId, parentLayerKey: parent.layer.layerKey)
        if children.isEmpty { return [] }
        let account = await accountScope()
        guard let account else { return [] }
        // The records are read from the copy on the phone. A collection that is not downloaded (or is another account's)
        // has none here, so it asks the portal's related summary instead, as Android does.
        let collection = try? await db.collection(id: collectionId)
        let downloaded = collection.map { $0.downloadedAt != nil && account.ownsCollection($0) } ?? false
        let live: JSONValue? = downloaded ? nil : await fetchLiveRelated(collectionId: collectionId, parent: parent)
        let layers = await CollectionFieldAccess.lowerAdd(db: db, collectionId: collectionId, scope: account,
                                                          layers: (try? await db.layers(collectionId: collectionId)) ?? [])
        // Rejected and sent rows are not waiting: a sent one is in the copy by now, a rejected one is for the Outbox.
        let queued = ((try? await db.queuedRows(collectionId: collectionId)) ?? []).filter { row in
            account.ownsQueueRow(row) && row.syncStatus != "rejected" && row.syncStatus != "synced"
        }
        var cards: [RelatedCard] = []
        for link in children {
            let child = layers.first { $0.dataLayerId == link.dataLayerId && $0.layerKey == link.childLayerKey }
            let childAddable = (child?.addable ?? false) && (child.map { $0.geometryType == nil || FormPlacement.isPointLayer($0.geometryType) } ?? false)
            if !downloaded {
                // Not on this phone: the portal's summary, plus this phone's unsent records. A summary that could not be read
                // (offline, no answer) shows only the unsent ones, with a note that the rest cannot load.
                let entry = live?["related"]?.arrayValue?.first { $0["layerId"]?.stringValue == link.childLayerKey }
                // The portal leaves out a related table this person may not read.
                if live != nil, entry == nil { continue }
                let built = LiveRelated.build(entry: entry ?? .object([:]), queued: queued, link: link, parentId: parent.globalId)
                let lines = built.rows.map { row in
                    RelatedCardRow(globalId: row.globalId,
                                   title: RelatedRows.rowTitle(row, sortField: link.sortField, recordName: link.recordName, formatMoment: Self.formatMoment),
                                   subtitle: RelatedRows.rowSubtitle(row, sortField: link.sortField, summaryField: link.summaryField, formatMoment: Self.formatMoment),
                                   pending: row.pending)
                }
                cards.append(RelatedCard(link: link, rows: lines, canAdd: childAddable && (entry == nil || built.canAdd), unavailable: live == nil,
                                         portalCount: entry == nil ? lines.count - built.rows.filter(\.pending).count : built.portalCount,
                                         capped: built.capped))
                continue
            }
            let rows = (try? await db.relatedRows(collectionId: collectionId, link: link, parentId: parent.globalId, ownQueued: queued)) ?? []
            let ordered = RelatedRows.order(rows, sortField: link.sortField)
            let lines = ordered.map { row in
                RelatedCardRow(globalId: row.globalId,
                               title: RelatedRows.rowTitle(row, sortField: link.sortField, recordName: link.recordName, formatMoment: Self.formatMoment),
                               subtitle: RelatedRows.rowSubtitle(row, sortField: link.sortField, summaryField: link.summaryField, formatMoment: Self.formatMoment),
                               pending: row.pending)
            }
            cards.append(RelatedCard(link: link, rows: lines, canAdd: childAddable))
        }
        return cards
    }

    /// "Nov 30, 2026, 2:40 PM" in this device's zone for a stored moment; a plain day reads "Dec 2, 2026".
    nonisolated static func formatMoment(_ text: String) -> String? {
        guard let seconds = RelatedRows.moment(text) else { return nil }
        let date = Date(timeIntervalSince1970: seconds)
        if text.count > 10 { return date.formatted(date: .abbreviated, time: .shortened) }
        // A plain day names no moment: shown as that day wherever the phone is.
        return date.formatted(Date.FormatStyle(date: .abbreviated, time: .omitted, timeZone: TimeZone(identifier: "UTC") ?? .current))
    }

    /// The middle of a stored shape's box, nil when there is no shape.
    nonisolated static func center(ofGeometry text: String?) -> LatLon? {
        guard let g = text.flatMap({ JSONValue.parse($0) }),
              let b = GeoBounds.ofFeatures([.object(["geometry": g])]), b.count == 4 else { return nil }
        return LatLon(lat: (b[1] + b[3]) / 2, lon: (b[0] + b[2]) / 2)
    }

    /// `remote: false` reads only this phone (the copy and the outbox): no portal call, no scan for another layer, and the
    /// last failure note is left alone. The lists use it, so a row never waits on the network. `layers` are the
    /// collection's layers already read with their map titles, when the caller has them.
    func loadRecord(collectionId: String, layerId: String, globalId: String, remote: Bool = true, layers: [LayerRecord]? = nil, quiet: Bool = false) async -> LoadedRecord? {
        let db = database
        if remote && !quiet { detailsFailure = nil; detailsUnreachable = false }
        guard let slash = layerId.lastIndex(of: "/") else { return nil }
        let dataLayerId = String(layerId[..<slash]), layerKey = String(layerId[layerId.index(after: slash)...])
        let allLayers: [LayerRecord]
        if let layers { allLayers = layers } else { allLayers = await Self.titledLayers(db, makeMapRepository(), collectionId) }
        guard var layer = allLayers.first(where: { $0.dataLayerId == dataLayerId && $0.layerKey == layerKey }) else { return nil }
        let account = await self.accountScope()
        // Only this account's own unsent edits count: another account's on the same phone are neither shown nor a reason
        // to treat the record as waiting.
        let queuedAll = (try? await db.queuedRows(collectionId: collectionId)) ?? []
        let rows = Self.ownEdits(queuedAll, of: globalId, dataLayerId: dataLayerId, layerKey: layerKey, account: account)
        // Another account's downloaded copy is not read; the portal answers for it below.
        let collectionRow = try? await db.collection(id: collectionId)
        let readable = account?.hasDownloadedCopy(collectionRow) ?? false
        var cached: FeatureRecord?
        if readable { cached = try? await db.feature(collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: globalId) }
        // The tap's layer and id found no row. The copy may hold it under another layer or another form of the id; the
        // map draws from this copy, so a drawn point is in it somewhere.
        if remote, readable, cached == nil, let found = try? await db.locateFeature(collectionId: collectionId, globalId: globalId) {
            cached = found
            let how = found.dataLayerId != dataLayerId || found.layerKey != layerKey ? "another layer" : (found.globalId == globalId ? "same key" : "other form of the id")
            Logger(subsystem: "org.gratisgis.field", category: "details").notice("tap id \(globalId, privacy: .public) found by fallback: \(how, privacy: .public)")
            layer = Self.layer(of: found, in: allLayers, else: layer)
        }
        let resolvedId = cached?.globalId ?? globalId
        var feature = cached.flatMap { JSONValue.parse($0.featureJson) }
        // A live collection keeps no records on the device: ask the portal for the one that was tapped.
        if remote, feature == nil, rows.isEmpty, let client {
            feature = await fetchLiveFeature(client, dataLayerId: dataLayerId, layerKey: layerKey, collectionId: collectionId, globalId: globalId, quiet: quiet)
        }
        if rows.isEmpty && feature == nil {
            // Say where it was looked for, so a report of this names the cause.
            if remote, !quiet, !detailsUnreachable, let why = detailsFailure { detailsFailure = why + (readable ? " Not in this phone's copy either." : " No copy of this collection on this phone is yours.") }
            return nil
        }
        var props = feature?["properties"]?.objectValue ?? [:]
        var geometry = feature?["geometry"]
        // Oldest first, so a later row's answers win.
        for row in rows.sorted(by: { $0.queuedAt < $1.queuedAt }) {
            if let changed = row.propertiesJson.flatMap({ JSONValue.parse($0) })?.objectValue { for (k, v) in changed { props[k] = v } }
            if let g = row.geometryJson.flatMap({ JSONValue.parse($0) }) { geometry = g }
        }
        return LoadedRecord(layer: layer, globalId: resolvedId, properties: .object(props), geometry: geometry, queued: !rows.isEmpty,
                            observationId: feature?["properties"]?["_observation_id"]?.stringValue,
                            onlyOnPhone: rows.contains { $0.op == "insert" },
                            refused: feature == nil && rows.contains { $0.op == "insert" && $0.syncStatus == "rejected" }
                                && !rows.contains { $0.op == "insert" && $0.syncStatus != "rejected" })
    }

    /// Why the last tap on a live feature found nothing, in the portal's own words, for the sheet to show.
    var detailsFailure: String?
    /// True when the last tap found nothing because the portal could not be asked (offline, timeout, a 5xx, a throttle),
    /// not because the feature is gone. The sheet then offers a retry instead of saying the feature is missing.
    var detailsUnreachable = false

    /// What one failed attempt means: whether the portal could not be asked, and the line to show for it.
    nonisolated static func liveFailure(_ error: Error) -> (unreachable: Bool, text: String) {
        isUnreachable(error) ? (true, "The portal could not be reached.") : (false, error.localizedDescription)
    }

    /// Whether `error` means the portal could not answer, as against an answer saying the feature is not there.
    nonisolated static func isUnreachable(_ error: Error) -> Bool {
        if let portal = error as? PortalError {
            switch portal {
            case .server, .rateLimit: return true
            case .notFound, .auth, .validation, .conflict: return false
            }
        }
        return true   // a URLError, a timeout, a dropped connection
    }

    private struct TimedOut: LocalizedError { var errorDescription: String? { "The portal did not answer in time." } }

    /// `operation`, or a `TimedOut` error when it takes longer than `seconds`.
    private static func capped<T: Sendable>(seconds: Double, _ operation: @escaping @Sendable () async throws -> T) async throws -> T {
        try await withThrowingTaskGroup(of: T.self) { group in
            group.addTask { try await operation() }
            group.addTask {
                try await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
                throw TimedOut()
            }
            defer { group.cancelAll() }
            return try await group.next()!
        }
    }

    /// The portal's copy of one feature, tried twice (a phone on a poor link drops the first often). Says why when it
    /// finds none in `detailsFailure`: a feature that is not there and a portal that could not be reached are
    /// different things to the person looking at the map.
    /// `quiet` leaves `detailsFailure` and `detailsUnreachable` alone: a list naming its rows must not write the error a
    /// details sheet is about to show.
    private func fetchLiveFeature(_ client: PortalClient, dataLayerId: String, layerKey: String, collectionId: String, globalId: String, quiet: Bool = false) async -> JSONValue? {
        func unreachable(_ v: Bool) { if !quiet { detailsUnreachable = v } }
        func failure(_ t: String) { if !quiet { detailsFailure = t } }
        for attempt in 0..<2 {
            // Each pass decides on its own: a 502 on the first try followed by "no such feature" on the second is gone.
            unreachable(false)
            do {
                let data = try await Self.capped(seconds: 15) {
                    try await client.featuresByEntity(dataLayerId: dataLayerId, layerKey: layerKey, collectionId: collectionId, globalId: globalId)
                }
                guard let text = String(data: data, encoding: .utf8), let root = JSONValue.parse(text) else {
                    // A page that is not the portal's JSON (a captive portal, a proxy error page) is a link problem.
                    unreachable(true)
                    failure("The portal could not be reached.")
                    return nil
                }
                guard case .array(let list)? = root["features"] else {
                    failure("The portal's answer had no features: " + String(text.prefix(120)))
                    return nil
                }
                if let first = list.first { return first }
                failure("The portal has no feature with id \(globalId) on this layer.")
                return nil
            } catch {
                let note = Self.liveFailure(error)
                unreachable(note.unreachable)
                failure(note.text)
                if attempt == 0 { try? await Task.sleep(nanoseconds: 500_000_000) }
            }
        }
        return nil
    }

    /// Tap mode for one collection, or nil when the field engine could not be loaded.
    func makeTapModel(collectionId: String, settings: AppSettings) -> TapModel? {
        if engine == nil { engine = try? FieldEngine.load() }
        guard let engine else { return nil }
        return TapModel(collectionId: collectionId, db: database, engine: engine, scope: { [weak self] in await self?.accountScope() },
                        location: location, userRequiredM: { settings.gpsRequiredM }, ruleLists: client,
                        onInserted: { [weak self] row in
                            self?.lastCapture = LastCapture(collectionId: row.collectionId, dataLayerId: row.dataLayerId, layerKey: row.layerKey,
                                                            globalId: row.globalId, at: Date())
                        },
                        onInsertFailed: { [weak self] row in
                            if self?.lastCapture?.globalId == row.globalId { self?.lastCapture = nil }
                        },
                        undone: $undoneGlobalId.compactMap { $0 }.eraseToAnyPublisher())
    }

    /// The Location and instruments screen's position source. The Bluetooth receiver slice swaps in a merged source here.
    func makeInstrumentsModel() -> InstrumentsModel { InstrumentsModel(source: instrumentsSource) }

    /// The position the Location screen and the track log read. `location` already folds in the Bluetooth receiver (its fix while fresh, the phone's otherwise).
    var instrumentsSource: InstrumentsSource { location }

    /// The track log, one for the whole app so a recording goes on while the screen is closed.
    private(set) lazy var trackLog = TrackLog(source: instrumentsSource, location: location, database: database,
                                              scope: { [weak self] in await self?.accountScope() })

    /// The cards the other slices add to the Location screen (receivers, track log).
    func makeInstrumentsSections() -> InstrumentsSections {
        InstrumentsSections(receivers: AnyView(ReceiversCard(source: gnss)), tracks: AnyView(TrackLogCard(log: trackLog)), recent: AnyView(RecentTracksCard(log: trackLog)))
    }

    func makeCaptureSupport(settings: AppSettings) -> CaptureSupport? {
        if engine == nil { engine = try? FieldEngine.load() }
        guard let engine else { return nil }
        let db = database
        let blobStore = self.blobStore
        let titles = makeMapRepository()
        // The half-drawn shape is kept in one small file beside the database, for the signed-in account only.
        let checkpoints: PlacementCheckpoints = (try? FieldDatabase.supportDirectory()).map {
            FilePlacementCheckpoints(url: $0.appendingPathComponent("placement-checkpoint.json"),
                                     owner: { [weak self] in await self?.accountScope().map { "\($0.userId)|\($0.portal)" } })
        } ?? NoPlacementCheckpoints()
        return CaptureSupport(
            location: location,
            setup: { [weak self] collectionId in
                // A related table or layer is added from its parent's details, never from the Collect list: the server
                // refuses a record that has no parent.
                let readStart = Date()
                let links = RelatedLinks.decode(try? await db.form(id: RelatedLinks.key(collectionId))) ?? []
                MapOpenLog.note("capture setup: related links read (\(links.count), \(MapOpenLog.ms(since: readStart)) ms)")
                let account = await self?.accountScope()
                let allLayers = await CollectionFieldAccess.lowerAdd(db: db, collectionId: collectionId, scope: account,
                                                                     layers: await Self.titledLayers(db, titles, collectionId))
                let layers = CollectionEntryRules.withoutChildren(allLayers, links: links)
                MapOpenLog.note("capture setup: layers read (\(layers.count), \(MapOpenLog.ms(since: readStart)) ms)")
                // How the map draws each layer, so a layer drawn by unique values offers a row per class.
                let specs = await titles.layerSpecs(collectionId: collectionId)
                MapOpenLog.note("capture setup: layer styles read (\(specs.count), \(MapOpenLog.ms(since: readStart)) ms)")
                let templates: [CaptureTemplate] = layers.flatMap { layer -> [CaptureTemplate] in
                    guard layer.addable, let kind = GeometryKind(layer.geometryType) else { return [] }
                    let paint = specs["\(layer.dataLayerId)/\(layer.layerKey)"]?.paint
                    return CaptureTemplate.rows(dataLayerId: layer.dataLayerId, layerKey: layer.layerKey, label: layer.label, kind: kind, paint: paint)
                }
                let collection = try? await db.collection(id: collectionId)
                return (templates, GpsRequirement.requiredM(dataJson: collection?.dataJson), ConfirmLocation.enabled(dataJson: collection?.dataJson),
                        CollectionNetwork.id(dataJson: collection?.dataJson), allLayers.map { "\($0.dataLayerId)/\($0.layerKey)" })
            },
            makeModel: { [location] onPlaced in
                CaptureModel(source: location, rules: FieldEngineGps(engine: engine),
                             geometry: FieldEngineGeometry(engine: engine), keepAlive: location, checkpoints: checkpoints, onPlaced: onPlaced)
            },
            makeForm: { [weak self] placed, collectionId, scanned in
                guard let self, let scope = await self.accountScope() else { throw FormEngineError(message: String(localized: "msg_signed_out_fill")) }
                // Kept first: a missing form or layer below must not lose a placed shape (it shows under Drafts).
                await FormCaptureModel.checkpoint(
                    featureId: placed.id, collectionId: collectionId, dataLayerId: placed.template.dataLayerId,
                    layerKey: placed.template.layerKey, formId: placed.template.layerKey, geometry: placed.geometry,
                    fix: placed.fix, scope: scope, schemaHash: nil, db: db, classPreset: placed.template.preset)
                guard let collection = try await db.collection(id: collectionId),
                      let layer = try await Self.titledLayers(db, titles, collectionId).first(where: {
                          $0.dataLayerId == placed.template.dataLayerId && $0.layerKey == placed.template.layerKey
                      }) else { throw FormEngineError(message: String(localized: "msg_layer_gone")) }
                let setup = FormCaptureSetup(collection: collection, layer: layer, scope: scope, featureId: placed.id,
                                             geometry: placed.geometry, fix: placed.fix)
                let model = try await FormCaptureModel.prepare(setup, db: db, engine: engine, userRequiredM: { settings.gpsRequiredM }, blobs: blobStore, fetchPickList: pickListFetcher,
                                                               scannedCode: scanned, classPreset: placed.template.preset)
                return await self.withPhotoEnvironment(model, settings: settings)
            },
            details: { [weak self] collectionId, layerId, globalId in
                guard let self, let record = await self.loadRecord(collectionId: collectionId, layerId: layerId, globalId: globalId) else { return nil }
                // A queued record's photos, voice notes and files wait on this phone and are not in its answers yet.
                var shown = record.properties
                var heldNames: [String: String] = [:]
                if record.queued, let scope = await self.accountScope() {
                    let held = await HeldFiles.load(db: db, scope: scope, collectionId: collectionId, dataLayerId: record.layer.dataLayerId,
                                                    layerKey: record.layer.layerKey, globalId: record.globalId, includeHeld: false)
                    if !held.isEmpty {
                        shown = .object(held.merged(into: record.properties?.objectValue ?? [:]))
                        heldNames = held.names
                    }
                }
                let fields = await FeatureReadout.fields(layer: record.layer, properties: shown, db: db, engine: engine, scope: await self.accountScope(), names: heldNames)
                var built = FeatureDetails.build(globalId: record.globalId, layerLabel: record.layer.label, fieldsJson: record.layer.fieldsJson, fields: fields,
                                                 properties: record.properties, geometry: record.geometry, queued: record.queued)
                built.layerId = "\(record.layer.dataLayerId)/\(record.layer.layerKey)"
                built.refused = record.refused
                if record.queued {
                    // The last attempt's reason, so a record that does not go says why instead of "when there is signal".
                    let mine = Self.ownEdits((try? await db.queuedRows(collectionId: collectionId)) ?? [], of: record.globalId,
                                             dataLayerId: record.layer.dataLayerId, layerKey: record.layer.layerKey, account: await self.accountScope())
                    built.queuedFailure = mine.compactMap { OutboxReason(json: $0.failureJson)?.text }.last
                }
                built.photoContext = PhotoContext(collectionId: collectionId, dataLayerId: record.layer.dataLayerId, layerKey: record.layer.layerKey,
                                                  globalId: record.globalId, attachmentsEnabled: record.layer.attachmentsEnabled,
                                                  properties: record.properties?.objectValue ?? [:],
                                                  onPortal: !record.queued || record.observationId != nil)
                built.photoService = PhotoServiceBox(service: self.makePhotoService())
                built.related = await self.relatedCards(collectionId: collectionId, parent: record)
                if let scope = await self.accountScope() {
                    let collectionRow = try? await db.collection(id: collectionId)
                    let collectionData = collectionRow.flatMap { JSONValue.parse($0.dataJson) }
                    let linkRow = try? await db.form(id: RelatedLinks.key(collectionId))
                    let links = RelatedLinks.decode(linkRow)
                    let access = (await CollectionFieldAccess.load(db: db, collectionId: collectionId, scope: scope))?
                        .entry(dataLayerId: record.layer.dataLayerId, layerKey: record.layer.layerKey)
                    built.deleteCascades = RelatedLinks.cascadesFrom(links ?? [], dataLayerId: record.layer.dataLayerId, layerKey: record.layer.layerKey)
                    built.canEdit = !record.refused && EditRules.mayEdit(layer: record.layer, properties: record.properties, queued: record.queued, userId: scope.userId,
                                                      collectionData: collectionData, access: access)
                    built.canMove = built.canEdit && VertexEdit.of(record.geometry) != nil
                    // A record still on this phone is always its person's own, so no window applies to it.
                    if !record.queued {
                        built.window = EditRules.window(layer: record.layer, properties: record.properties, userId: scope.userId,
                                                        collectionData: collectionData, access: access)
                    }
                    // A record only on this phone can always be thrown away, whatever the share says: nothing of it is on the portal.
                    built.canDelete = record.onlyOnPhone
                        || EditRules.mayDelete(layer: record.layer, properties: record.properties, queued: record.queued, userId: scope.userId,
                                               collectionData: collectionData, links: links, access: access)
                }
                return built
            },
            summaryContext: { collectionId in
                RowSummaryContext(layers: await Self.titledLayers(db, titles, collectionId), fields: await titles.layerFields(collectionId: collectionId))
            },
            summary: { [weak self] context, collectionId, layerId, globalId in
                guard let self, let record = await self.loadRecord(collectionId: collectionId, layerId: layerId, globalId: globalId,
                                                                   remote: true, layers: context.layers, quiet: true) else { return nil }
                let props = record.properties?.objectValue ?? [:]
                let fj: String? = context.fields[layerId] ?? record.layer.fieldsJson
                let title = FeatureDetails.title(properties: props, order: FeatureDetails.order(fieldsJson: fj ?? "[]", properties: props))
                return RowSummary(title: title, extras: RecordsInView.extrasOf(props, fieldsJson: fj, title: title ?? ""), properties: props, geometry: record.geometry)
            },
            detailsFailure: { [weak self] in self?.detailsFailure },
            detailsUnreachable: { [weak self] in self?.detailsUnreachable ?? false },
            delete: { [weak self] collectionId, layerId, globalId in
                guard let self, let scope = await self.accountScope() else { throw FormEngineError(message: String(localized: "msg_signed_out_delete")) }
                guard let record = await self.loadRecord(collectionId: collectionId, layerId: layerId, globalId: globalId) else {
                    throw FormEngineError(message: String(localized: "msg_feature_gone"))
                }
                // A refused record never reached the portal and is not folded away like a waiting one: throw out all of its
                // unsent rows (a later edit cannot fold into a refused insert either), its unsent children and the files
                // waiting with them, instead of queueing a delete for a feature the portal never had. Nothing goes unless
                // every row can: one being sent right now stays.
                if record.onlyOnPhone {
                    let all = (try? await db.queuedRows(collectionId: collectionId)) ?? []
                    let own = all.filter { $0.globalId == record.globalId && $0.dataLayerId == record.layer.dataLayerId
                        && $0.layerKey == record.layer.layerKey && scope.ownsQueueRow($0) }
                    if own.contains(where: { $0.op == "insert" && $0.syncStatus == "rejected" }) {
                        let children = Self.unsentChildren(of: record.globalId, in: all, scope: scope)
                        if try await db.discardUnsentRows(collectionId: collectionId, ids: (own + children).map(\.id)) {
                            await self.blobStore?.deleteAll(collectionId: collectionId, dataLayerId: record.layer.dataLayerId,
                                                            layerKey: record.layer.layerKey, globalId: record.globalId, forgettingEditOf: scope)
                            for child in children {
                                await self.blobStore?.deleteAll(collectionId: collectionId, dataLayerId: child.dataLayerId, layerKey: child.layerKey,
                                                                globalId: child.globalId, forgettingEditOf: scope)
                            }
                            return
                        }
                    }
                }
                let edit = FeatureEdit(collectionId: collectionId, op: "delete", dataLayerId: record.layer.dataLayerId, layerKey: record.layer.layerKey,
                                       globalId: record.globalId, geometry: nil, properties: nil, schemaHash: record.layer.schemaHash, scope: scope,
                                       baseObservationId: record.observationId,
                                       label: FeatureDetails.label(properties: record.properties, fieldsJson: record.layer.fieldsJson))
                let queue = FeatureQueue(db: db, engine: FieldEngineFold(engine: engine))
                let outcome = try await queue.enqueue(edit)
                // An unsent feature deleted on the phone never existed on the portal: its files go with it.
                if outcome == .annihilated {
                    await self.blobStore?.deleteAll(collectionId: collectionId, dataLayerId: record.layer.dataLayerId, layerKey: record.layer.layerKey,
                                                    globalId: record.globalId, forgettingEditOf: scope)
                }
                // Records added under it on this phone and not sent yet go with it, so they never reach the portal pointing
                // at a feature that is gone. Sent ones go with it on the portal. Found in the queue by their key to it, so a
                // live or not downloaded copy (which draws no related cards) is covered too.
                let links = RelatedLinks.decode(try? await db.form(id: RelatedLinks.key(collectionId))) ?? []
                let cascades = RelatedLinks.cascadesFrom(links, dataLayerId: record.layer.dataLayerId, layerKey: record.layer.layerKey)
                if cascades.isEmpty, record.onlyOnPhone {
                    // The related links may not be cached: an unsent parent's children are found by the key they hold to it.
                    for row in Self.unsentChildren(of: record.globalId, in: (try? await db.queuedRows(collectionId: collectionId)) ?? [], scope: scope) {
                        let drop = FeatureEdit(collectionId: collectionId, op: "delete", dataLayerId: row.dataLayerId, layerKey: row.layerKey,
                                               globalId: row.globalId, geometry: nil, properties: nil, schemaHash: row.schemaHash, scope: scope,
                                               baseObservationId: nil)
                        if (try? await queue.enqueue(drop)) == .annihilated {
                            await self.blobStore?.deleteAll(collectionId: collectionId, dataLayerId: row.dataLayerId, layerKey: row.layerKey, globalId: row.globalId, forgettingEditOf: scope)
                        }
                    }
                }
                if !cascades.isEmpty {
                    let rows = ((try? await db.queuedRows(collectionId: collectionId)) ?? []).filter { $0.op == "insert" && scope.ownsQueueRow($0) }
                    let layers = (try? await db.layers(collectionId: collectionId)) ?? []
                    for link in cascades {
                        let child = layers.first { $0.dataLayerId == link.dataLayerId && $0.layerKey == link.childLayerKey }
                        for row in rows where row.dataLayerId == link.dataLayerId && row.layerKey == link.childLayerKey {
                            let props = row.propertiesJson.flatMap { JSONValue.parse($0)?.objectValue } ?? [:]
                            guard RelatedLinks.belongsTo(props, link: link, parentId: record.globalId) else { continue }
                            let drop = FeatureEdit(collectionId: collectionId, op: "delete", dataLayerId: link.dataLayerId, layerKey: link.childLayerKey,
                                                   globalId: row.globalId, geometry: nil, properties: nil,
                                                   schemaHash: child?.schemaHash ?? row.schemaHash, scope: scope, baseObservationId: nil)
                            if (try? await queue.enqueue(drop)) == .annihilated {
                                await self.blobStore?.deleteAll(collectionId: collectionId, dataLayerId: link.dataLayerId, layerKey: link.childLayerKey,
                                                                globalId: row.globalId, forgettingEditOf: scope)
                            }
                        }
                    }
                }
            },
            makeRelated: { [weak self, location] collectionId, link, parentLayerId, parentId, parentTitle, parentGeometry in
                guard let self, let scope = await self.accountScope() else { throw FormEngineError(message: String(localized: "related_signed_out")) }
                guard let collection = try await db.collection(id: collectionId),
                      let layer = try await Self.titledLayers(db, titles, collectionId).first(where: {
                          $0.dataLayerId == link.dataLayerId && $0.layerKey == link.childLayerKey
                      }) else { throw FormEngineError(message: String(localized: "related_table_gone")) }
                let parent = RelatedParent(fkColumn: link.fkColumn, parentId: parentId, title: parentTitle, parentLayerId: parentLayerId)
                // A related point starts where the person is standing, else where its parent is, and can be moved from its form.
                var start: (geometry: JSONValue, fix: GpsFix?)?
                if FormPlacement.isPointLayer(layer.geometryType) {
                    start = RelatedPlacement.start(fix: location.fix, granted: location.permission == .granted,
                                                   nowElapsedMs: GpsFix.nowElapsedMs(), parentGeometry: parentGeometry)
                    if start == nil { throw FormEngineError(message: String(localized: "related_need_place")) }
                }
                let setup = FormCaptureSetup(collection: collection, layer: layer, scope: scope, featureId: UUID().uuidString.lowercased(),
                                             geometry: start?.geometry, fix: start?.fix, relatedTo: parent)
                let model = try await FormCaptureModel.prepare(setup, db: db, engine: engine, userRequiredM: { settings.gpsRequiredM }, blobs: blobStore, fetchPickList: pickListFetcher)
                return await self.withPhotoEnvironment(model, settings: settings)
            },
            makeTable: { [weak self] collectionId, dataLayerId, layerKey in
                guard let self, let scope = await self.accountScope() else { throw FormEngineError(message: String(localized: "msg_signed_out_fill")) }
                guard let collection = try await db.collection(id: collectionId),
                      let layer = try await db.layers(collectionId: collectionId).first(where: {
                          $0.dataLayerId == dataLayerId && $0.layerKey == layerKey
                      }) else { throw FormEngineError(message: String(localized: "msg_form_gone")) }
                let setup = FormCaptureSetup(collection: collection, layer: layer, scope: scope, featureId: UUID().uuidString.lowercased(),
                                             geometry: nil, fix: nil)
                let model = try await FormCaptureModel.prepare(setup, db: db, engine: engine, userRequiredM: { settings.gpsRequiredM }, blobs: blobStore, fetchPickList: pickListFetcher)
                return await self.withPhotoEnvironment(model, settings: settings)
            },
            makeEdit: { [weak self] collectionId, layerId, globalId in
                guard let self, let scope = await self.accountScope() else { throw FormEngineError(message: String(localized: "msg_signed_out_edit")) }
                guard let record = await self.loadRecord(collectionId: collectionId, layerId: layerId, globalId: globalId),
                      let collection = try await db.collection(id: collectionId) else {
                    // A record that is not here does not take the person's unsaved edit with it: it stays until they discard it.
                    var dataLayerId = layerId, layerKey = ""
                    if let slash = layerId.lastIndex(of: "/") { dataLayerId = String(layerId[..<slash]); layerKey = String(layerId[layerId.index(after: slash)...]) }
                    let key = EditDraft.key(scope: scope, collectionId: collectionId, dataLayerId: dataLayerId, layerKey: layerKey, globalId: globalId)
                    if case .none = await EditDraft.read(db: db, key: key) { throw FormEngineError(message: String(localized: "msg_feature_gone")) }
                    throw FormEngineError(message: String(localized: "edit_deleted_with_draft"))
                }
                // The record as the form opens: its answers, without the service columns.
                let original = (record.properties?.objectValue ?? [:]).filter { !$0.key.hasPrefix("_") }
                let setup = FormCaptureSetup(collection: collection, layer: record.layer, scope: scope, featureId: record.globalId, geometry: record.geometry, fix: nil,
                                             editing: FormEditContext(original: original, baseObservationId: record.observationId))
                let model = try await FormCaptureModel.prepare(
                    setup, db: db, engine: engine, userRequiredM: { settings.gpsRequiredM }, blobs: blobStore, fetchPickList: pickListFetcher,
                    existingAttachments: { [weak self] in
                        // Best effort: with no answer the form simply does not say how many the record has.
                        guard let client = self?.client else { return nil }
                        guard let list = try? await client.listAttachments(dataLayerId: record.layer.dataLayerId, layerKey: record.layer.layerKey,
                                                                           globalId: record.globalId) else { return nil }
                        // Not the ones already deleted here and waiting to be sent, and not a form photo answer (it has its own question).
                        let queued = (try? await db.attachmentDeletes(collectionId: collectionId, dataLayerId: record.layer.dataLayerId,
                                                                      layerKey: record.layer.layerKey, globalId: record.globalId)) ?? []
                        let hidden = Set(queued.filter { scope.ownsAttachmentDelete($0) && $0.state != BlobStates.rejected }.map(\.id))
                        let answers = Set(FeaturePhotos.descriptors(record.properties?.objectValue ?? [:]).map { FeaturePhotos.storageTail($0.key.isEmpty ? $0.url : $0.key) })
                        return ExistingAttachments.from(list, hidden: hidden, answerTails: answers)
                    },
                    deleteExisting: { [weak self] item in
                        let row = AttachmentDeleteRecord(id: item.id, collectionId: collectionId, dataLayerId: record.layer.dataLayerId,
                                                         layerKey: record.layer.layerKey, globalId: record.globalId, fileName: item.name,
                                                         mimeType: item.mime, queuedAt: QueueDrain.stamp(Date()), ownerUserId: scope.userId, portal: scope.portal)
                        try await db.enqueueAttachmentDelete(row)
                        await self?.syncSoon()
                    })
                return await self.withPhotoEnvironment(model, settings: settings)
            },
            makeMove: { [weak self] collectionId, layerId, globalId in
                guard let self, let record = await self.loadRecord(collectionId: collectionId, layerId: layerId, globalId: globalId),
                      let edit = VertexEdit.of(record.geometry) else { return nil }
                return MoveModel(edit: edit, geometry: FieldEngineGeometry(engine: engine))
            },
            saveMove: { [weak self] collectionId, layerId, globalId, shape in
                guard let self, let scope = await self.accountScope() else { throw FormEngineError(message: String(localized: "msg_signed_out_move")) }
                guard let record = await self.loadRecord(collectionId: collectionId, layerId: layerId, globalId: globalId) else {
                    throw FormEngineError(message: String(localized: "msg_feature_gone"))
                }
                let edit = FeatureEdit(collectionId: collectionId, op: "update", dataLayerId: record.layer.dataLayerId, layerKey: record.layer.layerKey,
                                       globalId: record.globalId, geometry: shape, properties: .object([:]), schemaHash: record.layer.schemaHash, scope: scope,
                                       baseObservationId: record.observationId,
                                       label: FeatureDetails.label(properties: record.properties, fieldsJson: record.layer.fieldsJson))
                try await FeatureQueue(db: db, engine: FieldEngineFold(engine: engine)).enqueue(edit)
            },
            drafts: { [weak self] collectionId in
                guard let self, let scope = await self.accountScope() else { return [] }
                let layers = await Self.titledLayers(db, titles, collectionId)
                let specs = await titles.layerSpecs(collectionId: collectionId)
                let choiceLabels = await ChoiceLabels.forLayers(specs, layers: layers, db: db, scope: scope)
                let rows = ((try? await db.drafts(collectionId: collectionId)) ?? []).filter { scope.ownsDraft($0) }
                var out: [DraftSummary] = []
                for row in rows {
                    let layer = layers.first(where: { $0.dataLayerId == row.dataLayerId && $0.layerKey == row.layerKey })
                    let at = Self.center(ofGeometry: row.geometryJson)
                    var summary = DraftSummary(id: row.id, layerLabel: layer?.label, updatedAt: row.updatedAt, center: at)
                    if let layer {
                        let props = JSONValue.parse(row.responseJson)?.objectValue ?? [:]
                        summary.title = FeatureDetails.title(properties: props, order: FeatureDetails.order(fieldsJson: layer.fieldsJson, properties: props))
                        let layerId = "\(layer.dataLayerId)/\(layer.layerKey)"
                        summary.symbol = specs[layerId].map { RecordSymbols.of($0, props, labels: choiceLabels[layerId] ?? [:]) }
                    }
                    if let layer, at != nil {
                        let answers = JSONValue.parse(row.responseJson)
                        let shape = row.geometryJson.flatMap { JSONValue.parse($0) }
                        let held = await HeldFiles.load(db: db, scope: scope, collectionId: collectionId, dataLayerId: layer.dataLayerId,
                                                        layerKey: layer.layerKey, globalId: row.id, includeHeld: true)
                        let fields = await FeatureReadout.fields(layer: layer, properties: answers, db: db, engine: engine, scope: scope, names: held.names)
                        var built = FeatureDetails.build(globalId: row.id, layerLabel: layer.label, fieldsJson: layer.fieldsJson, fields: fields,
                                                         properties: answers, geometry: shape, queued: false)
                        built.layerId = "\(layer.dataLayerId)/\(layer.layerKey)"
                        built.isDraft = true
                        built.canEdit = true
                        built.canDelete = true
                        summary.details = built
                        summary.geometry = shape
                    }
                    out.append(summary)
                }
                return out
            },
            resumeDraft: { [weak self] id in
                guard let self, let scope = await self.accountScope() else { throw FormEngineError(message: String(localized: "msg_signed_out_fill")) }
                guard let draft = try await db.draft(id: id), scope.ownsDraft(draft) else {
                    throw FormEngineError(message: String(localized: "msg_draft_gone"))
                }
                // A collection that is not on the phone (removed from it) has no layers or form to open: the draft is kept, and
                // the person is told to download the collection again. A downloaded collection without the layer is another thing.
                let stored = try await db.collection(id: draft.collectionId)
                let layers = try await Self.titledLayers(db, titles, draft.collectionId)
                guard let collection = stored, !layers.isEmpty else { throw DraftNeedsDownload() }
                guard let layer = layers.first(where: { $0.dataLayerId == draft.dataLayerId && $0.layerKey == draft.layerKey }) else {
                    throw DraftLayerGone()
                }
                let setup = FormCaptureSetup(
                    collection: collection, layer: layer, scope: scope, featureId: draft.id,
                    geometry: draft.geometryJson.flatMap { JSONValue.parse($0) },
                    fix: draft.gpsFixJson.flatMap { JSONValue.parse($0) }.flatMap { GpsFix(engineJSON: $0) })
                let model = try await FormCaptureModel.prepare(setup, db: db, engine: engine, draft: draft, userRequiredM: { settings.gpsRequiredM }, blobs: blobStore, fetchPickList: pickListFetcher)
                return await self.withPhotoEnvironment(model, settings: settings)
            },
            discardDraft: { id in
                // The files held for the feature go with it.
                if let draft = try? await db.draft(id: id), let layerId = draft.dataLayerId, let key = draft.layerKey {
                    await blobStore?.deleteAll(collectionId: draft.collectionId, dataLayerId: layerId, layerKey: key, globalId: id)
                }
                try? await db.deleteDraft(id: id)
            },
            syncSoon: { [weak self] in self?.syncSoon() },
            userRequiredM: { settings.gpsRequiredM })
    }

    /// Give a form's photos the live position, the receiver and the gallery copy switch.
    private func withPhotoEnvironment(_ model: FormCaptureModel, settings: AppSettings) -> FormCaptureModel {
        let environment = PhotoSupport.Environment(
            // Never an old or a coarse fix: it would put the wrong site on the picture.
            liveFix: { [location] in PhotoSupport.usableFix(location.fix, permission: location.permission) },
            hold: { [location] in
                location.requestPermission()
                return location.hold()
            },
            copyToGallery: { [settings, managed] in settings.saveToGallery && managed().allowGalleryCopy },
            currentScope: { [weak self] in await self?.accountScope() },
            notify: { [weak self] text in self?.lateNotice = text })
        // A recording that ends after its form was left finds the form again here, or its stored draft.
        OpenRecords.shared.register(model.openKey, model)
        model.photos?.formIsOpen = { [weak model] in model?.isOpen ?? false }
        model.attachments?.photos.formIsOpen = { [weak model] in model?.isOpen ?? false }
        model.photos?.environment = environment
        model.onInserted = { [weak self] row, leftBlank in
            self?.lastCapture = LastCapture(collectionId: row.collectionId, dataLayerId: row.dataLayerId, layerKey: row.layerKey,
                                            globalId: row.globalId, at: Date(), leftBlank: leftBlank)
        }
        model.onInsertFailed = { [weak self] row in
            if self?.lastCapture?.globalId == row.globalId { self?.lastCapture = nil }
        }
        // Layer rules read their pick lists from the portal when it answers in time (see DeviceRules).
        model.ruleLists = client
        model.startLiveFill()
        // An edit's own photos are made by a support of their own.
        model.attachments?.photos.environment = environment
        return model
    }

    /// What the details sheet uses to find and show a feature's pictures.
    func makePhotoService() -> PhotoService {
        if let built = builtPhotoService { return built }
        let service = buildPhotoService()
        builtPhotoService = service
        return service
    }

    /// Made once: its closures read the client and account when they run, so one serves every sheet.
    private var builtPhotoService: PhotoService?

    private func buildPhotoService() -> PhotoService {
        let db = database
        let store = blobStore
        let images = PhotoImages { [weak self] address in
            guard let client = self?.client else { throw PortalError.server(status: 0, message: String(localized: "msg_not_connected")) }
            return try await client.bytes(of: address)
        }
        return PhotoService(
            find: { [weak self] context, online in
                guard let self, let store, let scope = await self.accountScope() else { return [] }
                let rows = (try? await db.blobs(collectionId: context.collectionId, dataLayerId: context.dataLayerId,
                                                layerKey: context.layerKey, globalId: context.globalId)) ?? []
                // Deletes the person asked for and the portal has not confirmed keep their picture out of the strip.
                let queued = (try? await db.attachmentDeletes(collectionId: context.collectionId, dataLayerId: context.dataLayerId,
                                                              layerKey: context.layerKey, globalId: context.globalId)) ?? []
                let hidden = Set(queued.filter { scope.ownsAttachmentDelete($0) && $0.state != BlobStates.rejected }.map(\.id))
                let client = self.client
                return await FeaturePhotos.find(context, blobs: rows, fileURL: { store.url($0) }, scope: scope, online: online, hidden: hidden,
                                                listAttachments: client.map { c in { try await c.listAttachments(dataLayerId: context.dataLayerId,
                                                                                                                  layerKey: context.layerKey, globalId: context.globalId) } })
            },
            image: { photo, edge in await images.image(photo, maxEdge: edge) },
            delete: { [weak self] context, photo in
                guard let self, let scope = await self.accountScope() else { return true }
                if photo.id.hasPrefix("blob:") {
                    // Still on this phone: the file and its row go, and nothing is asked of the portal. Not while a drain
                    // is sending it: that one would register on the portal anyway, so it stays.
                    return await store?.deleteUnlessSending(String(photo.id.dropFirst(5))) ?? false
                } else if photo.id.hasPrefix("att:") {
                    let row = AttachmentDeleteRecord(id: String(photo.id.dropFirst(4)), collectionId: context.collectionId, dataLayerId: context.dataLayerId,
                                                     layerKey: context.layerKey, globalId: context.globalId, fileName: photo.name,
                                                     mimeType: photo.mime, queuedAt: QueueDrain.stamp(Date()), ownerUserId: scope.userId, portal: scope.portal)
                    try? await db.enqueueAttachmentDelete(row)
                    await self.syncSoon()
                }
                return true
            },
            open: { [weak self] file in
                switch file.source {
                case .held(let id): return store.flatMap { PreviewFiles.copy(of: $0.url(id), named: file.name) }
                case .stored(let address):
                    guard let client = self?.client, let data = try? await client.bytes(of: address) else { return nil }
                    return PreviewFiles.write(data, named: file.name)
                }
            },
            refusals: { [weak self] context in
                guard let self, let scope = await self.accountScope() else { return [] }
                let rows = (try? await db.attachmentDeletes(collectionId: context.collectionId, dataLayerId: context.dataLayerId,
                                                            layerKey: context.layerKey, globalId: context.globalId)) ?? []
                var out: [String] = []
                for row in rows where scope.ownsAttachmentDelete(row) && row.state == BlobStates.rejected {
                    out.append(Self.refusalSentence(row.failureJson))
                    try? await db.removeAttachmentDelete(id: row.id)
                }
                return out
            })
    }

    /// The portal's own sentence from a parked delete's failure text (`{code, params: {serverMessage, status}}`).
    nonisolated static func refusalSentence(_ failureJson: String?) -> String {
        let params = failureJson.flatMap { JSONValue.parse($0) }?["params"]
        return params?["serverMessage"]?.stringValue ?? params?["status"]?.stringValue ?? ""
    }

    /// The offline areas screen's model for one collection.
    func makeOfflineAreasModel(collectionId: String) -> OfflineAreasViewModel {
        let supportDir = (try? FieldDatabase.supportDirectory()) ?? FileManager.default.temporaryDirectory
        return OfflineAreasViewModel(
            collectionId: collectionId, db: database, supportDir: supportDir, locks: collectionLocks,
            fetchAreas: { [weak self] in
                guard let client = self?.client else { throw PortalError.server(status: 0, message: String(localized: "msg_not_connected")) }
                var response = try await client.listOfflineAreas(collectionId: collectionId)
                response.areas = response.areas.withExtras(fallbackName: String(localized: "offline_imagery"))
                return response
            },
            downloadArea: { [weak self] entry, onBytes in
                guard let self else { throw CancellationError() }
                let done = try await self.downloadAreaPackage(collectionId: collectionId, entry: entry, onBytes: onBytes)
                await self.mapsShouldReload()
                return done
            },
            renameArea: { [weak self] areaId, name in
                guard let client = self?.client else { throw PortalError.server(status: 0, message: String(localized: "msg_not_connected")) }
                try await client.renameOfflineArea(collectionId: collectionId, areaId: areaId, name: name)
            })
    }

    /// One area's package, under the collection's lock (a whole-collection download writes the same folder) and
    /// a background task with an expiration handler, as `runDownload` has.
    private func downloadAreaPackage(collectionId: String, entry: OfflineAreaWithPackage,
                                     onBytes: @escaping (Int64, Int64?) -> Void) async throws -> Bool {
        guard let client else { throw PortalError.server(status: 0, message: String(localized: "msg_not_connected")) }
        if engine == nil { engine = try FieldEngine.load() }
        guard let engine else { throw CancellationError() }
        let supportDir = try FieldDatabase.supportDirectory()
        return try await collectionLocks.withLock(collectionId) {
            let task = self.beginBackgroundWork("area-download")
            defer { task() }
            let downloader = OfflineDownloader(
                api: client, db: self.database, supportDir: supportDir,
                schemaHash: { try await engine.schemaHash(fields: $0) },
                deltaNext: { try await engine.callJSON("sync.deltaNext", $0) },
            pictures: FormPictures.shared.keeper)
            return try await downloader.downloadPackage(collectionId: collectionId, entry: entry, onBytes: onBytes)
        }
    }

    /// Ask the system for a little extra time if the app is backgrounded mid-download. The expiration handler
    /// ends the task, or the system kills the app when the time runs out. Call the returned closure to end it.
    func beginBackgroundWork(_ name: String) -> () -> Void {
        var task = UIBackgroundTaskIdentifier.invalid
        let end = {
            if task != .invalid {
                UIApplication.shared.endBackgroundTask(task)
                task = .invalid
            }
        }
        task = UIApplication.shared.beginBackgroundTask(withName: name, expirationHandler: end)
        return end
    }

    /// Take a shared map file off the phone: every row that names it goes, then the file.
    func removeSharedMap(path: String) async {
        guard let supportDir = try? FieldDatabase.supportDirectory() else { return }
        guard let scope = await accountScope() else { return }
        // Only this account's rows go; the file is deleted only when no row at all still names it.
        for row in (try? await database.packages(filePath: path)) ?? [] {
            guard let c = try? await database.collection(id: row.collectionId), scope.ownsCollection(c) else { continue }
            // Under the collection's lock, so a download of that collection is not mid-way through using the file.
            try? await collectionLocks.withLock(row.collectionId) {
                try await self.database.deletePackage(collectionId: row.collectionId, areaId: row.areaId)
            }
        }
        _ = try? await SharedPackages.releaseIfUnused(db: database, supportDir: supportDir, filePath: path)
    }

    /// What taking a collection off this phone would lose, for the confirmation.
    func removalPreview(collectionId: String) async -> RemovalPreview? {
        guard let scope = await accountScope(), let supportDir = try? FieldDatabase.supportDirectory() else { return nil }
        return await CollectionRemoval(db: database, blobs: blobStore, supportDir: supportDir, pictures: FormPictures.shared.keeper).preview(scope: scope, collectionId: collectionId)
    }

    /// The collection's saved utility network, when there is one and no other collection downloaded on this phone links to
    /// the same network (removing it would only mean downloading it again for that one).
    func removalNetworkOffer(collectionId: String) async -> NetworkHost.SavedCopy? {
        await removalNetwork(collectionId: collectionId).offer
    }

    /// The same, and whether the collection has a saved network that stays because another downloaded collection uses it.
    func removalNetwork(collectionId: String) async -> (offer: NetworkHost.SavedCopy?, keptForOthers: Bool) {
        guard let scope = await accountScope(), let rows = try? await database.allCollections(),
              let own = rows.first(where: { $0.id == collectionId }),
              let network = CollectionNetwork.id(dataJson: own.dataJson),
              let copy = await networks.savedCopies().first(where: { $0.id == network }) else { return (nil, false) }
        let usedElsewhere = rows.contains { $0.id != collectionId && $0.downloadedAt != nil && scope.ownsCollection($0)
            && CollectionNetwork.id(dataJson: $0.dataJson) == network }
        return usedElsewhere ? (nil, true) : (copy, false)
    }

    /// Whether any collection's download is running now (a saved network may be in use by it).
    var anyDownloadRunning: Bool { downloadModels.values.contains { $0.running } }

    /// The utility networks saved on this phone, for the Account screen.
    func savedNetworks() async -> [NetworkHost.SavedCopy] { await networks.savedCopies() }

    /// Delete one saved utility network by hand.
    func removeSavedNetwork(_ id: String) async {
        guard !anyDownloadRunning else { return }
        await networks.removeCopy(id)
    }

    /// Take a collection off this phone. False when a send is using part of it right now (nothing is changed).
    /// `alsoNetwork` is a saved utility network to remove with it, when the person chose that.
    func removeCollection(collectionId: String, alsoNetwork: String? = nil, confirmed: RemovalPreview? = nil) async throws -> CollectionRemoval.Result {
        guard let scope = await accountScope() else { throw PortalError.server(status: 0, message: String(localized: "msg_not_connected")) }
        let supportDir = try FieldDatabase.supportDirectory()
        let removal = CollectionRemoval(db: database, blobs: blobStore, supportDir: supportDir, pictures: FormPictures.shared.keeper)
        // Under the collection's lock, so a download of it is not mid-way through writing. The wait can be long, so the
        // removal counts unsent work again once it holds the lock.
        let result = try await collectionLocks.withLock(collectionId) {
            try await removal.removeConfirmed(scope: scope, collectionId: collectionId, confirmed: confirmed)
        }
        if result == .removed, let alsoNetwork { await networks.removeCopy(alsoNetwork) }
        return result
    }

    /// What the account holds on this device, for the Account screen's storage block.
    func storageReport() async -> StorageReport? {
        guard let scope = await accountScope() else { return nil }
        let all = (try? await database.allCollections()) ?? []
        let owned = all.filter { scope.ownsCollection($0) }
        let packages = (try? await database.packageBytes()) ?? []
        let features = (try? await database.featureBytes()) ?? []
        let schema = (try? await database.schemaBytes()) ?? []
        let files = ((try? await database.allPackages()) ?? []).map { PackageFile(collectionId: $0.collectionId, path: $0.filePath, bytes: $0.sizeBytes) }
        // Work not yet sent: what is queued (the answers and the shape) and the files waiting to go.
        let queuedRows = ((try? await database.queuedRows(scope: scope)) ?? [])
        let queued = Dictionary(grouping: queuedRows, by: \.collectionId).map { id, rows in
            CollectionBytes(collectionId: id, bytes: rows.reduce(Int64(0)) { $0 + Int64(($1.propertiesJson ?? "").utf8.count + ($1.geometryJson ?? "").utf8.count) })
        }
        let held = Dictionary(grouping: (try? await database.blobs(scope: scope)) ?? [], by: \.collectionId).map { id, rows in
            CollectionBytes(collectionId: id, bytes: rows.reduce(Int64(0)) { $0 + $1.sizeBytes })
        }
        return StorageModel.build(owned: owned, packages: packages, features: features, schema: schema, queued: queued, blobs: held, packageFiles: files)
    }

    /// A collection's layers with each one's name as the map's layer list shows it (the web map's own title for the
    /// layer), so every list, sheet and form header names a layer the same way. Falls back to the layer's own label.
    nonisolated static func titledLayers(_ db: FieldDatabase, _ repo: MapRepository, _ collectionId: String) async -> [LayerRecord] {
        let layers = (try? await db.layers(collectionId: collectionId)) ?? []
        let titles = await repo.layerTitles(collectionId: collectionId)
        return layers.map { l in
            var copy = l
            if let t = titles["\(l.dataLayerId)/\(l.layerKey)"] { copy.label = t }
            return copy
        }
    }

    func makeMapRepository() -> MapRepository {
        let caches = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        return MapRepository(
            db: database,
            supportDir: (try? FieldDatabase.supportDirectory()) ?? FileManager.default.temporaryDirectory,
            cacheDir: caches.appendingPathComponent("maps", isDirectory: true),
            scope: { [weak self] in await self?.accountScope() },
            portal: { [weak self] in self?.client },
            apiBase: { [weak self] in self?.client?.apiBaseUrl })
    }

    /// Only a managed phone whose organization asked for clearing watches for a removed account. Read once per launch.
    private static func revocationWatch() -> RevocationWatch? {
        ManagedConfig.current().clearsOnRevoke ? RevocationWatch(store: DefaultsRevocationStore()) : nil
    }

    /// The app's own wiring: the Keychain store, the system sign-in sheet.
    static func live() -> AppModel {
        #if DEBUG
        // The simulator UI tests (clients/ios/GratisFieldUITests) launch with GG_UITEST=1. Debug builds only: the
        // TestFlight archive is a Release build, so none of this is in the app people install.
        if UITestSeam.isActive { return UITestSeam.makeModel() }
        #endif
        let store = KeychainTokenStore()
        store.wipeOnFreshInstall()
        do {
            return AppModel(auth: AuthSession(store: store, revocation: revocationWatch()), web: WebAuthenticator(), database: try FieldDatabase.openDefault())
        } catch {
            return AppModel(auth: AuthSession(store: store, revocation: revocationWatch()), web: WebAuthenticator(), storageError: String(describing: error))
        }
    }

    /// The portal confirmed, twice, that the signed-in account was removed. Runs before the session is signed out so the
    /// account is still known. It first writes a marker saying which account is being cleared (so a kill halfway is resumed
    /// at the next launch), then clears this account's downloaded data and holds what was not sent.
    func accountRevoked() async {
        guard let scope = await accountScope() else { return }
        let host = URL(string: portalUrl)?.host ?? portalUrl
        // Added to the accounts still to clear, not written over them: another account's clear may be waiting on a download.
        let marker = ClearingMarker(userId: scope.userId, portal: scope.portal, portalHost: host, since: Date(), clearUnsent: managed().clearsUnsent)
        ClearingMarker.saveAll(ClearingMarker.adding(ClearingMarker.loadAll(defaults), marker), defaults)
        // Not awaited: this runs inside the portal call that saw the second refusal, and a download holds its collection's
        // lock across such calls, while the clear takes the same lock. Waiting here would hold both forever, and the
        // sign-out after this would never happen. The clear goes on apart from the request (Android does the same).
        Task { await resumeClearing() }
    }

    /// Runs a clear that the marker says is under way. Safe to run again: collections already cleared are simply gone.
    func resumeClearing() async {
        // One clear at a time: a launch-time resume and a revocation clear must not overlap. A marker added while a clear runs
        // is picked up by that clear's loop, which checks for more and ends with no suspension in between.
        guard !clearRunning else { return }
        clearRunning = true
        defer { clearRunning = false }
        guard let dir = try? FieldDatabase.supportDirectory() else { return }
        // Each account is tried once per start: one whose clear keeps failing must not hold up the accounts behind it.
        var tried: [ClearingMarker] = []
        while let marker = ClearingMarker.loadAll(defaults).first(where: { !tried.contains($0) }) {
            tried.append(marker)
            let found: HeldWork?
            do {
                // A recording by the account being cleared ends first, so its track is saved and then deleted with the rest.
                if TrackOwnership.endsForClear(owner: trackLog.recordingOwner, clearedUser: marker.scope.userId) { await trackLog.stopAndWait() }
                found = try await RevokeClear(db: database, blobs: blobStore, supportDir: dir, locks: collectionLocks)
                    .clearSynced(scope: marker.scope, portalHost: marker.portalHost, clearUnsent: marker.clearUnsent, now: marker.since)
            } catch {
                // An incomplete clear keeps its marker, so the next start tries again.
                Logger(subsystem: "org.gratisgis.field", category: "clear")
                    .error("clearing a removed account failed; it is tried again at the next start: \(String(describing: error), privacy: .public)")
                continue
            }
            downloadModels = [:]
            LayerVisibility.clearAll()
            CameraMemory.clearAll()
            clearSessionCaches()
            // Saved utility network copies are downloaded data of the account too.
            await networks.removeAll(userId: marker.scope.userId, portal: marker.scope.portal)
            // Paths and areas drawn or walked for the account are its data too.
            ShapeDraftFile.removeOwned(dir: dir.appendingPathComponent("shape-drafts", isDirectory: true),
                                       owner: "\(marker.scope.userId)|\(marker.scope.portal)")
            var list = HeldWork.removing(heldWorks, scope: marker.scope)
            if let found { list = HeldWork.replacing(list, with: found) }
            saveHeld(list)
            // The held record is saved before the marker goes, so a kill in between only repeats the clear. Only this marker goes.
            ClearingMarker.saveAll(ClearingMarker.removing(ClearingMarker.loadAll(defaults), marker), defaults)
        }
    }

    private func saveHeld(_ list: [HeldWork]) {
        HeldWork.saveAll(list, defaults)
        heldWorks = list
    }

    /// The person is done with one account's held work. Wiped when the organization asked for that, otherwise just hidden.
    func finishHeld(_ held: HeldWork) async {
        if held.clearUnsent, let dir = try? FieldDatabase.supportDirectory() {
            // A collection that is being sent right now is kept, and so is the record, until the next launch tries again.
            if await RevokeClear(db: database, blobs: blobStore, supportDir: dir, locks: collectionLocks).clearHeld(held) {
                saveHeld(HeldWork.removing(heldWorks, scope: held.scope))
            }
        } else {
            var hidden = held
            hidden.dismissed = true
            saveHeld(HeldWork.replacing(heldWorks, with: hidden))
        }
    }

    /// Held work is dropped when its account is back (enabled again, or signed in as it) so it sends as usual, and wiped
    /// once its 14 days are up when the organization asked for that.
    private func settleHeld(subject: String?) async {
        if let subject, heldWorks.contains(where: { $0.userId == subject }) {
            saveHeld(heldWorks.filter { $0.userId != subject })
        }
        for h in heldWorks where h.clearUnsent && managed().clearsUnsent && Date() >= h.until {
            await finishHeld(h)
        }
    }

    /// The outbox for one account's held work: the rescue file is made under that account even though nobody is signed in.
    func makeHeldOutboxViewModel(_ held: HeldWork) -> OutboxViewModel {
        let scope = held.scope
        return OutboxViewModel(db: database, blobs: blobStore, scope: { scope }, sync: { _ in nil })
    }

    /// Read the stored session at launch.
    func restore() async {
        await auth.setBeforeSignIn { [weak self] subject in
            await MainActor.run { self?.trackLog.stopIfNotFor(subject) }
        }
        let tokens = await auth.currentTokens
        isSignedIn = tokens != nil
        signedInAs = tokens.flatMap { $0.username ?? $0.subject }
        signedInSubject = tokens?.subject
        if let subject = tokens?.subject { defaults.set(subject, forKey: Key.lastPerson) }
        isRestoring = false
        // A clear that was cut short by the app being killed finishes first.
        await resumeClearing()
        await settleHeld(subject: tokens?.subject)
        // A locked address that differs from the one this session belongs to ends that session.
        applyManagedConfig()
        // Signed in before saved portals existed: keep this portal too, so switching away does not lose it.
        if tokens != nil, !portalUrl.isEmpty { rememberPortal(username: signedInAs) }
        if let held = linkHold.release() { acceptLink(held) }
        if tokens != nil { Task { await self.lookForMovedWork() } }
        if listener == nil {
            // A refresh can find the session dead (revoked, idled out). Follow the actor so the screen never lags it.
            listener = Task { [weak self] in
                guard let changes = self?.auth.changes else { return }
                for await signedIn in changes {
                    guard let self else { return }
                    let tokens = await self.auth.currentTokens
                    self.isSignedIn = signedIn && tokens != nil
                    self.signedInAs = signedIn ? tokens.flatMap { $0.username ?? $0.subject } : nil
                    self.signedInSubject = signedIn ? tokens?.subject : nil
                    // A session found dead leaves no one's photos or opened files for whoever holds the phone next.
                    if !self.isSignedIn { self.clearSessionCaches() }
                    // A session that ends by itself does not stop a recording (the person may be walking a line). Someone
                    // else signing in does, and the track is saved under the person who made it.
                    if self.isSignedIn { self.trackLog.stopIfNotFor(tokens?.subject) }
                    await self.trackLog.refresh()
                    // Work made on another address of this portal is asked about once the person is signed in.
                    if self.isSignedIn { await self.lookForMovedWork() } else { self.clearAddressQuestion() }
                }
            }
        }
    }

    private var listener: Task<Void, Never>?
    private var linkHold = LinkHold()

    /// A collection link or QR code was opened. Same portal and signed in: the root view opens the collection once
    /// the list is loaded. Signed out: the portal address is filled in and the link waits for the person's sign-in.
    /// Signed in to a different portal: nothing changes (a link never signs anyone out) and the person is told why.
    func acceptLink(_ offered: CollectionLink) {
        // Not before the stored session is restored: until then everyone looks signed out.
        guard let link = linkHold.offer(offered, restoring: isRestoring) else { return }
        let same = CollectionLink.samePortal(portalUrl, link.portal)
        if portalLocked && !same {
            error = String(format: String(localized: "link_managed_other_portal"), portalUrl)
            return
        }
        if isSignedIn && !same {
            error = String(format: String(localized: "link_other_portal"), link.portal)
            return
        }
        if !isSignedIn && !same {
            portalUrl = link.portal
            addressFromLink = Self.normalized(link.portal).lowercased()
            portal = nil
        }
        error = nil
        pendingLink = link
    }

    /// A QR code was scanned on the sign-in screen: act on it when it is a collection link, say so when it is not.
    func acceptScannedLink(_ text: String) {
        if let link = CollectionLink.parse(text) { acceptLink(link) } else { error = String(localized: "link_bad_code") }
    }

    func finishLink(notice: String? = nil) {
        pendingLink = nil
        if let notice { error = notice }
    }

    func setPortalUrl(_ text: String) {
        guard !portalLocked else { return }
        portalUrl = text
        error = nil
    }

    /// "portal.example.org" means https. An address that already says http:// or https:// is kept as typed.
    nonisolated static func normalized(_ text: String) -> String {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines).trimmingTrailingSlashes()
        if t.isEmpty { return t }
        return t.contains("://") ? t : "https://" + t
    }

    /// Set when the sign-in server is new for this portal: the person confirms the hosts before the sheet opens.
    /// `fromLink`: the address came from a link or QR code for a portal this phone has not used before, with nothing else to show.
    struct IssuerConfirm: Equatable { let portalHost: String; let issuerHost: String; let apiHost: String?; var fromLink = false }

    /// The portal address a link or QR code filled in. It only counts while the box still holds that address.
    private var addressFromLink: String?
    @Published var confirmIssuer: IssuerConfirm?

    /// What was discovered for a sign-in waiting on the person. Continue uses exactly this, never a second answer.
    private struct HeldSignIn { let url: String; let info: PortalInfo; let config: OidcConfig; let local: Bool }
    private var held: HeldSignIn?

    private func trustedIssuerKey(_ url: String) -> String { "app.trustedIssuer." + SavedPortals.key(url) }

    func cancelSignInConfirm() {
        held = nil
        confirmIssuer = nil
    }

    func confirmSignIn() async {
        guard let h = held, !busy else { return }
        held = nil
        addressFromLink = nil
        confirmIssuer = nil
        await run(url: h.url, info: h.info, config: h.config, local: h.local)
    }

    /// Discover the portal, open the sign-in sheet, and finish the exchange. A sign-in server not seen before for this
    /// portal is confirmed first. When the portal requires its identity provider the page opens straight at it. `local`
    /// skips that, for the emergency local admin (the same way in as `/signin?local=1` on the web).
    func signIn(local: Bool = false) async {
        applyManagedConfig(reopen: false)
        let url = Self.normalized(portalUrl)
        guard !url.isEmpty, !busy else { return }
        guard SignInTrust.looksLikeAddress(url) else {
            error = String(localized: "signin_bad_address")
            return
        }
        guard SignInTrust.isAllowedAddress(url) else {
            error = String(localized: "signin_https_only")
            return
        }
        busy = true
        error = nil
        let info: PortalInfo
        let config: OidcConfig
        do {
            info = try await PortalDiscovery.discover(portalUrl: url, session: session)
            config = try await auth.discover(issuer: info.auth.issuer)
        } catch {
            // A 404 while finding the portal means nothing answers as a GratisGIS portal at this address.
            self.error = Self.discoveryFailure(error)
            busy = false
            return
        }
        busy = false
        // A managed phone is pointed at its portal by the organization, so a link adds no step there.
        let fromLink = addressFromLink == url.lowercased() && managed().portalUrl == nil
        if SignInTrust.needsConfirm(portalUrl: url, issuer: info.auth.issuer, apiBaseUrl: info.api.baseUrl,
                                    trusted: defaults.string(forKey: trustedIssuerKey(url)), fromLink: fromLink) {
            held = HeldSignIn(url: url, info: info, config: config, local: local)
            let apiHost = SignInTrust.host(info.api.baseUrl)
            let issuerHost = SignInTrust.host(info.auth.issuer)
            let shownApi = apiHost == SignInTrust.host(url) ? nil : apiHost
            confirmIssuer = IssuerConfirm(portalHost: SignInTrust.host(url), issuerHost: issuerHost, apiHost: shownApi,
                                          fromLink: shownApi == nil && issuerHost == SignInTrust.host(url))
            return
        }
        await run(url: url, info: info, config: config, local: local)
    }

    private func run(url: String, info: PortalInfo, config: OidcConfig, local: Bool) async {
        busy = true
        error = nil
        defer { busy = false }
        do {
            portalUrl = url
            portal = info
            connect(to: info)
            defaults.set(url, forKey: Key.portalUrl)
            if let data = try? JSONEncoder().encode(info) { defaults.set(data, forKey: Key.portalInfo) }
            rememberFieldPolicy(info)
            // The last person's sign-in server session may not have ended (no connection at sign-out). Ending it first keeps the
            // browser from carrying them into this sign-in; when that still cannot be done the page opens in a private session.
            let ended = await auth.prepareSignIn()
            // Signing in again from the "please sign in again" banner happens with the first person's screens still open.
            let storedSubject = await auth.currentTokens?.subject
            let previousSubject = PersonChange.previous(screens: defaults.string(forKey: Key.lastPerson), stored: storedSubject,
                                                        signedIn: isSignedIn ? signedInSubject : nil)
            let authorization = try await auth.beginSignIn(config: config, providerHint: local ? nil : info.auth.providerOnly)
            let redirect = try await web.authenticate(url: authorization, callbackScheme: AuthSession.callbackScheme, ephemeral: !ended)
            let tokens = try await auth.completeSignIn(redirect: redirect)
            // A walk belongs to the person who started it: someone else signing in ends it (the same person coming back does not).
            ShapeWalker.stopIfNotFor(tokens.subject)
            if PersonChange.differs(previousSubject, tokens.subject) {
                // A different person: nothing of the one who left may carry on. The open screens are rebuilt (they are keyed by the person
                // in GratisFieldApp); work waiting to send stays under its owner.
                downloadModels = [:]
                LayerVisibility.clearAll()
                CameraMemory.clearAll()
                clearSessionCaches()
            }
            signedInAs = tokens.username ?? tokens.subject
            signedInSubject = tokens.subject
            if let subject = tokens.subject { defaults.set(subject, forKey: Key.lastPerson) }
            defaults.set(SignInTrust.fingerprint(issuer: info.auth.issuer, apiBaseUrl: info.api.baseUrl), forKey: trustedIssuerKey(url))
            isSignedIn = true
            rememberPortal(username: signedInAs)
            await settleHeld(subject: tokens.subject)
            // Signed in again to the old portal so waiting work can go out: look again whether the switch can happen.
            if managedSwitch != nil { recheckSwitch(reopen: true) }
        } catch SignInError.cancelled {
            // The person closed the sheet. Nothing to say.
        } catch {
            self.error = Self.friendly(error)
        }
    }

    /// Copies of other people's photos, opened attachments and card previews, which live in the cache folders.
    private func clearSessionCaches() {
        // The pick list's search indexes are built from this account's copy of a layer.
        Task { await PickIndexCache.shared.forget() }
        // The names kept for features picked from the portal are this account's.
        PickNames.shared.clear()
        PhotoImages.clearCache()
        PreviewFiles.clear()
        CollectionPreviews().clear()
        FormPictures.shared.clearAll()
        // A rescue file is a copy made from work still in the database, so it is not kept for whoever holds the phone next.
        try? FileManager.default.removeItem(at: FileManager.default.temporaryDirectory.appendingPathComponent("gratisgis-rescue", isDirectory: true))
    }

    func signOut() async {
        // A recording belongs to the person who started it: it ends and is saved under them, so the next person's
        // movements are never added to it.
        trackLog.stop()
        // A walk of a path or area ends too, even with the phone locked: nothing more is recorded for the person who left.
        ShapeWalker.stopAll()
        await auth.signOut()
        // The next person must not see this person's download errors or shortfalls.
        downloadModels = [:]
        // Which layers they turned off is theirs too (kept across a session that merely expired, as on Android).
        LayerVisibility.clearAll()
        CameraMemory.clearAll()
        clearSessionCaches()
        isSignedIn = false
        signedInAs = nil
        signedInSubject = nil
        defaults.removeObject(forKey: Key.lastPerson)
        await trackLog.refresh()
    }

    /// What the person is told after a failed sign-in: plain words for the usual refusals and a lost connection.
    /// Everything else keeps `describe`'s text, which the download notes and the logs rely on.
    nonisolated static func friendly(_ error: Error) -> String {
        switch error {
        case PortalError.auth(let status, let message, _) where ProviderOnly.isRefusal(status: status, message: message):
            return String(localized: "error_provider_only")
        case PortalError.auth(let status, _, _) where status == 401: return String(localized: "error_session_expired")
        case PortalError.notFound: return String(localized: "error_not_found")
        case let e as PortalError where e.status == 429 || e.status >= 500: return String(localized: "error_server_busy")
        case let e as URLError where [.notConnectedToInternet, .cannotFindHost, .cannotConnectToHost, .timedOut, .networkConnectionLost].contains(e.code):
            return String(localized: "error_no_connection")
        default: return describe(error)
        }
    }

    /// What the person is told when finding the portal at a typed address fails: a plain sentence for the few causes they can
    /// act on, never the system's own wording (Android `SignInProblems`). The portal's own refusals and the sign-in checks'
    /// sentences are shown as they are.
    nonisolated static func discoveryFailure(_ error: Error) -> String {
        switch error {
        case PortalError.notFound:
            return String(localized: "error_no_portal_here")
        case let e as URLError:
            switch e.code {
            case .cannotFindHost, .dnsLookupFailed:
                return String(localized: "signin_host_unknown")
            case .secureConnectionFailed, .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateHasUnknownRoot,
                 .serverCertificateNotYetValid, .clientCertificateRejected, .clientCertificateRequired:
                return String(localized: "signin_tls_failed")
            case .appTransportSecurityRequiresSecureConnection:
                return String(localized: "signin_https_only")
            case .badURL, .unsupportedURL:
                return String(localized: "signin_bad_address")
            case .notConnectedToInternet, .networkConnectionLost, .dataNotAllowed, .internationalRoamingOff:
                return String(localized: "error_no_connection")
            default:
                return String(localized: "signin_unreachable")
            }
        case is DecodingError:
            // An answer the app cannot read: a web page, not the portal's JSON.
            return String(localized: "error_no_portal_here")
        default:
            return friendly(error)
        }
    }

    nonisolated static func describe(_ error: Error) -> String {
        switch error {
        case let e as PortalError: return "\(e.status): \(e.message)"
        case let e as SignInError: return "Sign-in failed: \(e.errorDescription ?? "")"
        default: return error.localizedDescription
        }
    }
}

/// What a form-first collection's start screen reads from the device.
struct StartInfo: Equatable {
    struct Waiting: Identifiable, Equatable {
        let id: String
        let layerLabel: String?
        let status: OutboxStatus
        let queuedAt: String
    }
    /// The tables a new record can go on.
    var targets: [LayerRecord] = []
    /// False when the device holds no layers of the collection yet (nothing downloaded or prepared).
    var hasLayers = false
    /// False once the layers are on the device and none takes new records for this account.
    var canAdd = true
    /// Photos of this collection the portal refused: nothing else will send them, so the page says so.
    var refusedPhotos = 0
    var waiting: [Waiting] = []
}

