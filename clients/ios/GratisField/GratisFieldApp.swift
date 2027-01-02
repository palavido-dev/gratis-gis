// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

@main
struct GratisFieldApp: App {
    @StateObject private var router = AppRouter()
    @StateObject private var settings = AppSettings()
    @StateObject private var model: AppModel
    @StateObject private var list: CollectionsViewModel

    init() {
        let live = AppModel.live()
        _model = StateObject(wrappedValue: live)
        _list = StateObject(wrappedValue: live.makeCollectionsViewModel())
        // Map tiles of a collection that is not downloaded come from the portal and need the sign-in.
        PortalTileAuth.install { await live.tileToken() }
        PortalTileAuth.setApiBase(live.client?.apiBaseUrl)
        // Sending in the background must be registered before launch finishes.
        BackgroundSend.register(model: live)
    }

    /// The page screenshot test pins the scheme; a normal launch (and every Release build) uses the setting.
    private static func scheme(_ chosen: ColorScheme?) -> ColorScheme? {
        #if DEBUG
        return UITestSeam.collectionPageScheme ?? chosen
        #else
        return chosen
        #endif
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(router)
                .environmentObject(settings)
                .environmentObject(model)
                .environmentObject(list)
                .task { await model.restore() }
                .preferredColorScheme(Self.scheme(settings.theme.colorScheme))
                .tint(Contour.accent)
        }
    }
}

/// The navigation stack: Collections at the bottom, everything else pushed on top.
struct RootView: View {
    @EnvironmentObject private var router: AppRouter
    @EnvironmentObject private var settings: AppSettings
    @EnvironmentObject private var model: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @StateObject private var net = ConnectivityMonitor()

    @EnvironmentObject private var list: CollectionsViewModel

    var body: some View {
        #if DEBUG
        // The UI test gallery draws one page of the collection screen from plain values, with no portal (see CollectionPageGallery).
        if let key = UITestSeam.collectionPageKey { CollectionPageGallery(key: key) } else { content }
        #else
        content
        #endif
    }

    private var content: some View {
        Group {
            if let problem = model.storageError {
                StorageErrorView(problem: problem)
            } else if model.isRestoring {
                Contour.surface0.ignoresSafeArea().overlay(ProgressView())
            } else if !model.isSignedIn {
                SignInScreen()
            } else {
                stack
                    // Another person signing in over open screens starts them afresh: none of the first person's state carries on.
                    .id(model.signedInSubject)
                    .overlay(alignment: .bottom) { UndoCaptureBar() }
                    .overlay(alignment: .bottom) { NoticeBar() }
            }
        }
        .alert(model.lateNotice ?? "", isPresented: Binding(get: { model.lateNotice != nil }, set: { if !$0 { model.lateNotice = nil } })) {
            Button(String(localized: "camera_done"), role: .cancel) {}
        }
        // A collection link or QR code (#1815), from the camera app, Safari or a message.
        .onOpenURL { url in
            if let link = CollectionLink.parse(url.absoluteString) { model.acceptLink(link) }
        }
        .onChange(of: scenePhase) { phase in
            if phase == .active {
                model.applyManagedConfig()
                // The organization may have changed the voice or track log limits, or the portal its own setting.
                model.applyFieldPolicy()
                Task { await model.refreshFieldPolicy() }
            }
        }
        // Back online: a changed portal setting arrives now, not only at the next sign-in.
        .onChange(of: net.online) { online in
            if online {
                Task { await model.refreshFieldPolicy() }
                // A look that found no connection is made again.
                if model.isSignedIn { Task { await model.lookForMovedWork() } }
            }
        }
        // Work made on another address of this portal. Nothing moves until the person says so, and the question names both addresses.
        .alert("address_move_title", isPresented: Binding(get: { model.addressOffer != nil }, set: { _ in })) {
            Button("address_move_send") { if let offer = model.addressOffer { Task { await model.moveWorkHere(offer) } } }
            Button("address_move_keep", role: .cancel) { if let offer = model.addressOffer { Task { await model.keepWorkWhereItIs(offer) } } }
        } message: {
            if let offer = model.addressOffer {
                Text(verbatim: String(format: String(localized: "address_move_body"), offer.items, offer.from, offer.to))
            }
        }
        // Device management now requires another portal. Work waiting for this one is not stranded: the notice can be closed
        // (it comes back on each return), and nothing is deleted whichever way it ends.
        .sheet(isPresented: Binding(get: { model.pendingSwitch.map { !$0.dismissed } ?? false }, set: { if !$0 { model.dismissSwitchNotice() } })) {
            ManagedSwitchSheet(openOutbox: { router.push(.outbox) })
        }
    }

    /// Open the collection a link points at, once the list says whether the person may see it.
    private func resolveLink() async {
        guard let link = model.pendingLink else { return }
        await list.reload()
        // A refused sign-in keeps the link for after signing in again.
        if list.catalogue.authFailed { return }
        let found = list.catalogue.collections.first { $0.id.lowercased() == link.collectionId }
        if let item = found, list.catalogue.error == nil || item.downloaded {
            model.finishLink()
            router.popToRoot()
            router.push(item.opensTap ? .tap(collectionId: item.id) : item.opensMap(portalReachable: !list.catalogue.offline && list.catalogue.error == nil) ? .map(collectionId: item.id) : .collection(id: item.id))
        } else if list.catalogue.error != nil {
            model.finishLink(notice: String(localized: "link_unreachable"))
        } else {
            model.finishLink(notice: String(localized: "link_not_available"))
        }
    }

    private var stack: some View {
        NavigationStack(path: $router.path) {
            CollectionsScreen()
                .navigationDestination(for: Destination.self) { destination in
                    switch destination {
                    case .account: AccountScreen()
                    case .outbox: OutboxScreen(model: model.makeOutboxViewModel())
                    case .collectionOutbox(let id): OutboxScreen(model: model.makeOutboxViewModel(), focusCollectionId: id)
                    case .collection(let id, let showDrafts): CollectionScreen(collectionId: id, opensDrafts: showDrafts)
                    case .map(let id, let openDownload): MapScreen(collectionId: id, openDownload: openDownload, repository: model.makeMapRepository(), capture: model.makeCaptureSupport(settings: settings),
                                                      provision: { id in await model.provision(collectionId: id) })
                    case .submissions(let id): SubmissionsScreen(collectionId: id, load: model.recentLoader(), details: model.makeCaptureSupport(settings: settings)?.details)
                    case .tap(let id):
                        if let tap = model.makeTapModel(collectionId: id, settings: settings) {
                            TapScreen(model: tap, location: model.location, title: String(localized: "tap_open"))
                                .task(id: model.syncGeneration) { await tap.recheck() }
                        }
                    case .offlineAreas(let id): OfflineAreasScreen(model: model.makeOfflineAreasModel(collectionId: id), collectionId: id)
                    case .featureDetails: ScreenPlaceholder(titleKey: "screen_feature_details", detail: "Slice I8")
                    case .locationInstruments: InstrumentsScreen(model: model.makeInstrumentsModel(), sections: model.makeInstrumentsSections())
                    }
                }
        }
        .environment(\.photoService, model.makePhotoService())
        .onAppear { UIApplication.shared.isIdleTimerDisabled = settings.keepScreenOn }
        .onChange(of: settings.keepScreenOn) { UIApplication.shared.isIdleTimerDisabled = $0 }
        // What was captured goes out when the person signs in, comes back to the app, or the network returns.
        .task { model.sendMinutes = SendPolicy.clean(settings.sendMinutes); await model.sweepBlobs(); model.syncSoon(); await model.trackLog.closeInterrupted() }
        .onChange(of: settings.sendMinutes) { model.sendModeChanged($0) }
        .task(id: model.pendingLink) { await resolveLink() }
        .onChange(of: scenePhase) { phase in
            if phase == .active { model.applyManagedConfig(); model.syncSoon() }
            // Leaving with records still waiting: ask iOS for a slot to send them in.
            if phase == .background { Task { await model.scheduleBackgroundSend() } }
        }
        .onChange(of: net.online) { online in if online { model.syncSoon() } }
    }
}
