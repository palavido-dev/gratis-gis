// SPDX-License-Identifier: AGPL-3.0-or-later
import MapLibre
import Combine
import SwiftUI

/// What the map screen binds to: the loaded collection, which layers are on, and the basemap in force.
@MainActor
final class MapViewModel: ObservableObject {
    enum State: Equatable { case loading, noCollection, openFailed, openRefused, ready(MapContent) }

    @Published private(set) var state: State = .loading
    /// The map has been opening for a few seconds: the screen says it is still working.
    @Published private(set) var slowOpen = false
    @Published private(set) var visible: Set<String> = []
    /// The org's basemap library, once read, and the one the person picked (nil: the web map's own).
    @Published private(set) var basemapOptions: [BasemapOption] = []
    @Published private(set) var pickedBasemapId: String?
    /// Where the view is looking, so a prepared package that covers it can win over the online basemap.
    @Published var center: LatLon?
    /// The camera's zoom and heading as the map last settled; read when the list's Zoom is about to move it. Not published.
    var cameraZoom = 0.0
    var cameraHeading = 0.0
    /// A request to move the camera to a box; the view acts on each new one once.
    @Published private(set) var zoomRequest: ZoomRequest?
    /// The map's heading, for the compass. Its own object, so turning the map redraws only the compass.
    let compass = CompassModel()
    /// A one-off camera move from a control (Locate, the compass); the view acts on each new one once.
    @Published private(set) var cameraCommand: CameraCommand?
    /// A downloaded collection is shown from the portal instead of its copy on the phone.
    @Published private(set) var viewLive = false
    /// The connection was lost on this visit and the map moved to the copy by itself. When it returns the map stays on
    /// the copy (it never jumps mid-edit) and the pill offers to go back live.
    @Published private(set) var lostConnection = false
    /// Going live was tried and the portal did not answer; the map stayed on the copy.
    @Published private(set) var liveUnreachable = false
    private var wasOnline: Bool?

    struct CameraCommand: Equatable {
        enum Kind: Equatable {
            case center(LatLon), resetNorth
            /// One zoom level in or out (the + and - buttons).
            case zoomIn, zoomOut
            /// Centre in the part of the map the details sheet leaves visible (above its half-height detent).
            case centerAboveSheet(LatLon)
            /// Put the camera back at a view taken earlier (the list's "Back to the previous view").
            case restore(LatLon, zoom: Double, heading: Double)
        }
        let id = UUID()
        let kind: Kind
    }

    func send(_ kind: CameraCommand.Kind) { cameraCommand = CameraCommand(kind: kind) }

    struct ZoomRequest: Equatable {
        let id = UUID()
        let bounds: [Double]
        /// Fit the box in the top half of the map, above a half height sheet.
        var aboveSheet = false
    }

    private let collectionId: String
    private let repository: MapRepository
    /// Fetch a collection's layers and forms when it is not on the device, so it can be captured into live.
    private let provision: (String) async -> Void
    /// Asks whether the portal answers before the map goes live.
    private let reachPortal: (String) async -> Bool

    init(collectionId: String, repository: MapRepository, provision: @escaping (String) async -> Void = { _ in },
         reachPortal: ((String) async -> Bool)? = nil) {
        self.collectionId = collectionId
        self.repository = repository
        self.provision = provision
        self.reachPortal = reachPortal ?? { id in await repository.canReachPortal(collectionId: id) }
    }

    func load() async {
        let started = Date()
        LiveOpenNote.shared.refused = false
        MapOpenLog.note("map: opening \(collectionId)")
        // A map that takes a while says so (a download of the same collection holds the lock the first read waits on).
        let slow = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 4_000_000_000)
            if !Task.isCancelled { self?.slowOpen = true }
        }
        defer { slow.cancel(); slowOpen = false }
        let first = await repository.load(collectionId: collectionId)
        let stored = first != nil
        MapOpenLog.note("map: collection \(stored ? "is" : "is not") on the phone (\(MapOpenLog.ms(since: started)) ms)")
        // Signed in, so the collection is the portal's to give: a refused or failed read says so, instead of telling
        // the person to download what they only wanted to look at.
        func failed() -> State { repository.hasPortal ? (LiveOpenNote.shared.refused ? .openRefused : .openFailed) : .noCollection }
        // On the phone but its live map could not be read: provisioning has nothing to add, and a second read would wait
        // out the same budget again.
        if first == nil, await repository.holdsCollection(collectionId) {
            MapOpenLog.note("map: the collection is on the phone but its map could not be read (\(MapOpenLog.ms(since: started)) ms)")
            state = failed()
            return
        }
        if !stored { await provision(collectionId) }
        let read: MapContent?
        if let first { read = first } else { read = await repository.load(collectionId: collectionId) }
        guard let content = read else {
            MapOpenLog.note("map: no collection after \(MapOpenLog.ms(since: started)) ms")
            state = failed()
            return
        }
        MapOpenLog.note("map: ready after \(MapOpenLog.ms(since: started)) ms")
        visible = LayerVisibility.apply(content.layers, saved: LayerVisibility.saved(collectionId))
        basemapOptions = content.basemapOptions
        state = .ready(content)
        if let mapId = content.mapId, let fresh = await repository.refreshBasemapOptions(mapId: mapId) {
            basemapOptions = fresh
            if let id = pickedBasemapId, !fresh.contains(where: { $0.id == id }) { pickedBasemapId = nil }
        }
    }

    /// Read the collection again (a queued insert now draws) without touching which layers are on.
    /// False when the map could not be read (a live map the portal would not give), and the screen is left as it was.
    @discardableResult
    func reloadContent() async -> Bool {
        guard let content = await repository.load(collectionId: collectionId, viewLive: viewLive) else { return false }
        state = .ready(content)
        return true
    }

    /// The pill's flip between the portal's live data and the copy on the phone.
    func setViewLive(_ on: Bool) async {
        guard viewLive != on else { return }
        liveUnreachable = false
        if on {
            // A signal is not a data path: stay on the copy, and say so, when the portal does not answer.
            guard await reachPortal(collectionId) else {
                liveUnreachable = true
                return
            }
            lostConnection = false
        }
        viewLive = on
        // A collection this phone holds whose live map could not be read (the portal would not give it, or did not
        // answer): stay on the copy on the phone, and say so, not a saved copy under a Live pill. Android goes back to
        // the copy the same way, for a downloaded collection. Nothing to read at all (no collection here) is not that.
        if !(await reloadContent()), on, await repository.holdsCollection(collectionId) {
            viewLive = false
            liveUnreachable = true
        }
    }

    /// The network came or went. Only a drop during this visit counts as a loss (one that starts offline does not); the
    /// map goes to the copy on the phone by itself and stays there when the connection returns.
    func connectionChanged(online: Bool) async {
        defer { wasOnline = online }
        guard !online else { return }
        if wasOnline == true { lostConnection = true }
        if viewLive { await setViewLive(false) }
    }

    /// Pick a basemap from the library. Picking the web map's own clears the pick: it is what draws when
    /// nothing is picked, and it is the radio row marked current then.
    func pickBasemap(_ id: String, ownId: String?) {
        pickedBasemapId = (id == ownId) ? nil : id
    }

    /// The row marked current in the Basemaps list: the pick, else the web map's own.
    func currentBasemapId(content: MapContent) -> String? {
        pickedBasemapId.flatMap { id in id == content.onlineBasemapId ? nil : id } ?? content.onlineBasemapId
    }

    func setVisible(_ id: String, _ on: Bool) {
        if on { visible.insert(id) } else { visible.remove(id) }
        // Remembered per collection, so a visit to the Outbox or a restart does not turn every layer back on.
        if case .ready(let content) = state, let spec = content.layers.first(where: { $0.id == id }) {
            LayerVisibility.save(collectionId, id: id, on: on, defaultOn: spec.visible)
        }
    }

    /// Move the camera to a layer's features. Nothing happens for a layer that has none.
    func zoom(to spec: MapLayerSpec, content: MapContent) {
        guard let text = content.geoJson[spec.id], let collection = JSONValue.parse(text),
              let b = GeoBounds.ofFeatures(collection["features"]?.arrayValue ?? []) else { return }
        zoomRequest = ZoomRequest(bounds: b)
    }

    /// Move the camera to a box (a listed record's), in the part of the map a half height sheet leaves showing.
    func zoom(toBounds b: [Double], aboveSheet: Bool) {
        zoomRequest = ZoomRequest(bounds: b, aboveSheet: aboveSheet)
    }

    func choice(online: Bool, content: MapContent) -> BasemapChoice {
        chooseBasemap(online: online, packages: content.packages, center: center ?? content.bounds.map(Self.centre),
                      onlineBasemap: content.onlineBasemap,
                      picked: basemapOptions.first(where: { $0.id == pickedBasemapId && $0.id != content.onlineBasemapId })?.basemap,
                      offlinePickedBasemapId: offlineImageryPick(content: content))
    }

    /// The picked basemap, when it is imagery saved for this place: offline it is drawn from its package.
    private func offlineImageryPick(content: MapContent) -> String? {
        guard let id = pickedBasemapId else { return nil }
        let here = offlineBasemapsAt(content.packages, center: center ?? content.bounds.map(Self.centre))
        return here.contains(where: { $0.basemapId == id }) ? id : nil
    }

    /// Basemap ids that draw while offline: the imagery saved for this place, and the map's own basemap when a
    /// streets package covers it. Nil online, where every basemap loads.
    func availableOffline(online: Bool, content: MapContent) -> Set<String>? {
        guard !online else { return nil }
        let here = offlineBasemapsAt(content.packages, center: center ?? content.bounds.map(Self.centre))
        var ids = Set(here.compactMap(\.basemapId))
        if here.contains(where: { !$0.isRaster }), let own = content.onlineBasemapId { ids.insert(own) }
        return ids
    }

    /// The row marked current while offline: what the map is drawing from its packages.
    func shownBasemapId(online: Bool, content: MapContent) -> String? {
        if !online, case .offline(let pkg) = choice(online: online, content: content) {
            return pkg.basemapId ?? content.onlineBasemapId
        }
        return currentBasemapId(content: content)
    }

    static func centre(_ b: [Double]) -> LatLon {
        LatLon(lat: (b[1] + b[3]) / 2, lon: (b[0] + b[2]) / 2)
    }
}

/// One collection's map: its downloaded layers over an offline package or the web map's basemap.
struct MapScreen: View {
    @StateObject private var model: MapViewModel
    @StateObject private var connectivity = ConnectivityMonitor()
    @State private var showLayers = false
    /// The records-in-view list: its model (not observed here, so a search keystroke never redraws the map), the part of
    /// the map on screen, the phone's place, and what to do once the sheet has left.
    @State private var listModel: RecordsInViewModel
    @State private var showList = false
    @State private var viewArea: ViewArea?
    @State private var listHere: LatLon?
    @State private var listPickedShape: JSONValue?
    @State private var reopenList = false
    @State private var pendingDetails: (layerId: String, globalId: String)?
    @State private var pendingNavigate: NavigateSession?
    @State private var pendingLocate = false
    /// Every alert the map shows goes through this queue (see `MapAlertQueue`), so two never collide and none is dropped.
    @StateObject private var alerts = MapAlertQueue()
    /// What waits to send and what was refused, for the header chips.
    @State private var unsentCounts = UnsentCounts()
    @StateObject private var battery = BatteryMonitor()
    /// VoiceOver or Switch Control is on: the zoom buttons show.
    @State private var assistiveTechOn = Self.assistiveTechIsOn
    @State private var placingBarHeight: CGFloat = 0
    @State private var capture: CaptureModel?
    /// Tells this screen when the capture model changes what the map draws. `capture` is held as plain state, which does not
    /// watch the model's own changes, so the map was told about a new vertex only when something else (moving the map, a
    /// new position) happened to update the screen.
    @StateObject private var sketchWatch = CaptureSketchWatch()
    @State private var formModel: FormCaptureModel?
    /// The hands-free voice session: "point" drops a point at the GPS fix, and the values are spoken into its form.
    @StateObject private var handsFree = HandsFreeState(listens: !UITestSeam.isActive)
    @State private var captureError: String?
    @State private var savedNote = false
    @State private var drafts: [DraftSummary] = []
    @State private var showDrafts = false
    @State private var shown: DetailsPhase?
    @State private var editRequest: FeatureDetails?
    /// A related record being added from a feature's sheet, and the feature to come back to after the form.
    @State private var addRelatedRequest: (details: FeatureDetails, link: RelatedLink)?
    @State private var relatedReturn: (layerId: String, globalId: String)?
    /// The features this details sheet was reached through (a sample from its visit from its site): the sheet shows a way back.
    @State private var detailsTrail = DetailsTrail.empty
    @State private var moveRequest: FeatureDetails?
    /// A feature's shape being moved, and which feature it is.
    @State private var moving: MoveSession?
    /// The utility network trace on this map: open or not, where the map was tapped, what the trace draws over the map,
    /// and the height of its panel so the Add button stays above it.
    @State private var showTrace = false
    @State private var traceTap: NetworkTap?
    @State private var traceOverlay = TraceOverlay.empty
    @State private var traceHeight: CGFloat = 0
    /// Walking to a feature: its name and shape.
    @State private var navigating: NavigateSession?
    @State private var detailsTap = 0
    @State private var showMore = false
    /// The "Download this area" sheet, and the map's view it takes the box from.
    @State private var showDownload = false
    /// A picked draft whose collection is no longer on the phone: say why, and offer the download. The draft stays.
    @State private var draftIssue: DraftIssue?
    @State private var moreChoice: MoreChoice?
    /// Scan to find: the scanner, and what it found, acted on once its cover has gone.
    @State private var showScan = false
    @State private var scanPending: ScanOutcome?
    @State private var scanShown: ScanOutcome?
    /// Reads what is under the placing pin, for snapping.
    @State private var snapProbe = SnapProbe()
    /// Several features under one tap, waiting for the person to pick one; `tapPicked` is opened once the list has left.
    @State private var tapChoices: [TapHit] = []
    /// The layers and field lists the rows of the current "What is here" list are named from, read once per tap.
    @State private var tapContext: Task<RowSummaryContext, Never>?
    @State private var tapPicked: TapHit?
    /// What a "What is here" row asked for besides details: walk to it. Carried out when the sheet has left.
    @State private var tapNavigate: NavigateSession?
    /// Where the map stood before a Zoom from the "What is here" list, so one tap brings it back.
    @State private var tapBack: (center: LatLon, zoom: Double, heading: Double)?
    /// Choices waiting for the records list or the details sheet to leave first (two sheets never share the screen).
    @State private var pendingChoices: [TapHit] = []
    /// A feature tapped while a draft preview was up: opened once the preview has left.
    @State private var pendingAfterPreview: (layerId: String, globalId: String)?
    /// A code scanned for an asset that was not found, waiting for the new feature it started to be placed.
    @State private var scanForNew: String?
    @State private var showRecent = false
    @State private var pickedRecent: RecentRow?
    /// A draft picked in the sheet. The form opens only once the sheet has finished leaving, so the two never overlap.
    @State private var reopen = SheetThenCover()
    /// A draft picked in the list that has a place: the map goes there and a short sheet offers to carry on.
    @State private var pickedDraft: DraftSummary?
    @State private var previewDraft: DraftSummary?
    @State private var locationHold: LocationHold?
    @State private var collectionRequiredM: Double?
    /// The utility network the owner linked to this collection, and the data layers ("item/layerKey") its copy holds.
    @State private var collectionNetworkId: String?
    @State private var collectionLayerKeys: [String] = []
    @Environment(\.scenePhase) private var scenePhase
    @Environment(\.dismiss) private var dismiss
    @EnvironmentObject private var settings: AppSettings
    @EnvironmentObject private var app: AppModel
    @EnvironmentObject private var router: AppRouter
    private let previews = BasemapPreviews()
    private let support: CaptureSupport?
    private let picker: MapPicker?
    /// The points of the path or area being drawn over a form's map (see `MapPicker.shape`).
    @State private var shapePoints: [LatLon]
    /// The point and distance of the area buffer being placed over a form's map (see `MapPicker.buffer`).
    @State private var bufferPlaced: BufferAnswer.Buffer?
    /// The stops, way of travelling and ringed stop of the route being planned over a form's map (see `MapPicker.route`).
    @State private var routeStops: [LatLon]
    @State private var routeProfile: String
    @State private var routeSelected: Int?
    private let collectionId: String
    /// What the title menu lists; read once when the map opens.
    @State private var switchable: [CollectionSummary] = []

    /// Opens the "Download this area" sheet once the map is up (the collection page's Download button).
    private let openDownload: Bool
    /// The sheet opens once per visit, not each time the map comes back from another screen.
    @State private var openedDownload = false

    init(collectionId: String, openDownload: Bool = false, repository: MapRepository, capture support: CaptureSupport? = nil,
         picker: MapPicker? = nil, provision: @escaping (String) async -> Void = { _ in }) {
        self.openDownload = openDownload
        self.picker = picker
        _shapePoints = State(initialValue: picker?.shape?.start ?? [])
        _bufferPlaced = State(initialValue: picker?.buffer?.start)
        _routeStops = State(initialValue: picker?.route?.start?.stops ?? [])
        _routeProfile = State(initialValue: picker?.route?.start?.profile ?? picker?.route?.startProfile ?? "auto")
        self.collectionId = collectionId
        _model = StateObject(wrappedValue: MapViewModel(collectionId: collectionId, repository: repository, provision: provision))
        _listModel = State(wrappedValue: RecordsInViewModel(repository: repository))
        self.support = support
    }

    /// The screen and its first sheets. The rest of the chain is in `body`: one long chain of modifiers is more than the
    /// type checker will take in one expression.
    private var screen: some View {
        Group {
            switch model.state {
            case .loading:
                ZStack {
                    Contour.surface0.ignoresSafeArea()
                    VStack(spacing: Spacing.s12) {
                        ProgressView()
                        if model.slowOpen {
                            Text("map_loading_slow").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                                .multilineTextAlignment(.center).padding(.horizontal, Spacing.gutter)
                                .accessibilityIdentifier("map.loading.slow")
                        }
                    }
                }
                .accessibilityLabel(Text("map_loading"))
            case .noCollection:
                VStack { Text("map_no_collection").font(FieldFont.body).foregroundStyle(Contour.muted).padding(Spacing.gutter) }
                    .frame(maxWidth: .infinity, maxHeight: .infinity).background(Contour.surface0)
            case .openFailed:
                VStack { Text("map_online_only_failed").font(FieldFont.body).foregroundStyle(Contour.muted).padding(Spacing.gutter)
                    .accessibilityIdentifier("map.online_only_failed") }
                    .frame(maxWidth: .infinity, maxHeight: .infinity).background(Contour.surface0)
            case .openRefused:
                VStack { Text("map_online_only_refused").font(FieldFont.body).foregroundStyle(Contour.muted).padding(Spacing.gutter)
                    .accessibilityIdentifier("map.online_only_refused") }
                    .frame(maxWidth: .infinity, maxHeight: .infinity).background(Contour.surface0)
            case .ready(let content):
                let choice = model.choice(online: connectivity.online, content: content)
                ZStack(alignment: .top) {
                    MapLibreView(content: content, choice: choice, visible: model.visible, zoomRequest: model.zoomRequest,
                                 command: model.cameraCommand, startCenter: picker?.start, remembersCamera: picker == nil, leftHanded: settings.leftHanded, sketchJSON: sketchJSON,
                                 listInset: (showList || showDownload) ? 0.5 : 0, onViewArea: { viewArea = $0 },
                                 onBearingChange: { model.compass.bearing = $0 },
                                 onCameraChange: { model.cameraZoom = $0; model.cameraHeading = $1 },
                                 onFeaturesTap: { hits in tappedFeatures(hits) },
                                 trace: traceOverlay,
                                 onTraceTap: traceTapHandler,
                                 tapToPlace: capture?.phase == .placing || picker != nil, snapProbe: snapProbe) { model.center = $0 }
                        .ignoresSafeArea(edges: .bottom)
                    thumbStack
                    // Zoom is by pinch; the + and - buttons are for people using VoiceOver or Switch Control (Android shows
                    // them for TalkBack and the like). They would run into the Navigate card, so they step aside for it.
                    if assistiveTechOn && navigating == nil { zoomStack }
                    captureLayer
                    tracePanel
                    if let picker {
                        if let buffer = picker.buffer {
                            BufferDrawPanel(draw: buffer, placed: $bufferPlaced, center: model.center,
                                            snap: { snapProbe.snapped($0, enabled: settings.snapToFeatures, drawing: nil) },
                                            snapped: pickerSnap != nil, moveTo: { model.send(.center($0)) })
                        } else if let route = picker.route {
                            RouteDrawPanel(draw: route, stops: $routeStops, profile: $routeProfile, selected: $routeSelected, center: model.center,
                                           snap: { snapProbe.snapped($0, enabled: settings.snapToFeatures, drawing: nil) },
                                           snapped: pickerSnap != nil, moveTo: { model.send(.center($0)) })
                        } else if let shape = picker.shape {
                            ShapeDrawPanel(draw: shape, vertices: $shapePoints, center: model.center,
                                           snap: { snapProbe.snapped($0, enabled: settings.snapToFeatures, drawing: nil) },
                                           snapped: pickerSnap != nil, moveTo: { model.send(.center($0)) })
                        } else {
                            pickerLayer(picker)
                        }
                    }
                    VStack(spacing: Spacing.s8) {
                        // The move and placing hints take the top of the map; the pill would sit on them.
                        if picker == nil && moving == nil && capture?.phase != .placing { modePill(content) }
                        HandsFreeBar(state: handsFree)
                        if let session = navigating, let support {
                            NavigateOverlay(location: support.location, geometry: session.geometry, title: session.title,
                                            onClose: { navigating = nil })
                        }
                        // A low battery says so, with a way to send what is waiting while there is still charge.
                        if let reading = battery.reading, reading.level != .fine {
                            BatteryNotice(reading: reading, waiting: connectivity.online ? unsentCounts.waiting : 0, onOutbox: { router.push(.outbox) })
                        }
                        if model.liveUnreachable {
                            Banner("map_live_unreachable", tone: .warn, icon: FieldIcons.cloudOff)
                        }
                        if choice == .noBasemapHere {
                            // Online, "go online" is no advice: the map's basemap did not come, or is one this app cannot draw.
                            Banner(connectivity.online ? "map_no_basemap_online" : "map_no_basemap_here", tone: .info, icon: FieldIcons.map)
                        }
                    }
                    .padding(Spacing.s12)
                    if let captureError {
                        Banner(verbatim: captureError, tone: .danger, icon: FieldIcons.alertTriangle)
                            .padding(Spacing.s12).frame(maxHeight: .infinity, alignment: .center)
                    }
                    if savedNote {
                        VStack(spacing: Spacing.s4) {
                            Text("details_queued").font(FieldFont.rowTitle)
                            Text("details_queued_note").font(FieldFont.secondary)
                        }
                        .padding(Spacing.s12)
                            .background(.regularMaterial, in: RoundedRectangle(cornerRadius: Radius.md))
                            .frame(maxHeight: .infinity, alignment: .center)
                    }
                }
            }
        }
        .onPreferenceChange(PlacingBarHeightKey.self) { placingBarHeight = $0 }
        // Follows the queue itself, so a capture, an undo or a discard shows at once, online or not.
        .task { await loadSwitchable() }
        .task { for await rows in await app.queuedRowsStream() { unsentCounts = UnsentCounts.sum(UnsentCounts.byCollection(rows)) } }
        .onPreferenceChange(TraceHeightKey.self) { traceHeight = $0 }
        .onReceive(NotificationCenter.default.publisher(for: UIAccessibility.voiceOverStatusDidChangeNotification)) { _ in
            assistiveTechOn = Self.assistiveTechIsOn
        }
        .onReceive(NotificationCenter.default.publisher(for: UIAccessibility.switchControlStatusDidChangeNotification)) { _ in
            assistiveTechOn = Self.assistiveTechIsOn
        }
        .onReceive(support?.location.fixes ?? Empty<GpsFix?, Never>().eraseToAnyPublisher()) { finishPendingLocate($0) }
        .alert(alertTitle, isPresented: Binding(get: { alerts.current != nil }, set: { _ in })) {
            // Only a tapped button is an answer: SwiftUI may reset the binding itself when it drops an alert.
            if alertOpensSettings {
                Button(String(localized: "capture_settings_open")) {
                    alerts.answered()
                    if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
                }
            }
            Button(String(localized: alertCloseKey), role: .cancel) { alerts.answered() }
        } message: { alertMessage }
        .fieldScreen(title: title, onBack: { handsFree.end(); dismiss() }, choices: titleMenuShown ? titleChoices : [], onChoose: switchCollection) {
            // Chips shrink to an icon and a number on a phone, as on Android, so the title keeps its room.
            HeaderQueueChips(waiting: unsentCounts.waiting, refused: unsentCounts.refused, online: connectivity.online,
                             open: { router.push(.outbox) })
            if picker == nil, case .ready = model.state, !drafts.isEmpty {
                draftsChipButton
            }
            if picker == nil, case .ready = model.state {
                Button { showMore = true } label: {
                    FieldIcon(FieldIcons.moreVertical).foregroundStyle(Contour.ink)
                        .frame(width: Spacing.touchTarget, height: Spacing.touchTarget)
                }
                .accessibilityLabel(Text("map_more"))
            }
        }
        .sheet(isPresented: $showMore, onDismiss: {
            // Opened once the menu has left, so two sheets are never on screen together.
            let choice = moreChoice
            moreChoice = nil
            switch choice {
            case .recent?: showRecent = true
            case .outbox?: handsFree.end(); router.push(.outbox)
            case .scan?: showScan = true
            case .downloadArea?: showDownload = true
            case .collectionPage?, .offlineAreas?: openCollectionScreen(choice)
            case .trace?: showTrace = true
            case .location?: router.push(.locationInstruments)
            case .voicePoints?: startVoicePoints()
            case nil: break
            }
        }) {
            MapMoreSheet(showTrace: collectionNetworkId != nil, showVoicePoints: canStartVoicePoints) { choice in
                moreChoice = choice
                showMore = false
            }
            .presentationDetents([.height(400 + (collectionNetworkId != nil ? 56 : 0) + (canStartVoicePoints ? 56 : 0))])
        }
        .fullScreenCover(isPresented: $showScan, onDismiss: { afterScan(); coverLeft() }) {
            if case .ready(let content) = model.state {
                ScanToFindView(
                    lookup: { code in await app.findAsset(collectionId: content.collectionId, code: code, online: connectivity.online) },
                    onResult: { outcome in scanPending = outcome; showScan = false },
                    onClose: { showScan = false })
            }
        }
        .scanAnswers($scanShown) { runScanNext($0) }
        .sheet(isPresented: Binding(get: { !tapChoices.isEmpty }, set: { if !$0 { tapChoices = [] } }), onDismiss: {
            // Closed for good (not to open a record or walk to one): the saved view goes with it.
            if tapPicked == nil && tapNavigate == nil { tapBack = nil }
            if let n = tapNavigate {
                tapNavigate = nil
                tapBack = nil
                navigating = n
                return
            }
            guard let pick = tapPicked else { return }
            tapPicked = nil
            tapBack = nil
            openDetails(layerId: pick.layerId, globalId: pick.globalId)
        }) {
            TapChoiceSheet(hits: tapChoices, canGoBack: tapBack != nil, onNeed: { await nameHit($0) },
                           onZoom: { zoomToTapped($0) }, onBack: { goBackFromTapped() },
                           onDetails: { tapPicked = $0; tapChoices = [] },
                           onNavigate: { hit in
                               tapNavigate = NavigateSession(title: hit.label ?? hit.layerTitle, geometry: hit.geometry)
                               tapChoices = []
                           },
                           onClose: { tapChoices = [] })
                .presentationDetents([.medium, .large])
                .solidSheetBackground()
                .mapStaysTouchable(upThrough: .medium)
        }
        .sheet(isPresented: $showRecent, onDismiss: {
            guard let row = pickedRecent else { return }
            pickedRecent = nil
            if let lat = row.lat, let lon = row.lon { model.send(.centerAboveSheet(LatLon(lat: lat, lon: lon))) }
            openDetails(layerId: "\(row.dataLayerId)/\(row.layerKey)", globalId: row.globalId)
        }) {
            if case .ready(let content) = model.state {
                RecentSheet(collectionId: content.collectionId, load: app.recentLoader(),
                            onPick: { pickedRecent = $0; showRecent = false }, onClose: { showRecent = false })
                    .presentationDetents([.medium, .large])
            }
        }
        .fullScreenCover(item: $formModel, onDismiss: { reopenParent(); coverLeft() }) { form in
            if let support {
                FormCaptureScreen(model: form, title: form.setup.layer.label, location: support.location,
                                  voiceSession: handsFree.on ? handsFree.mic : nil,
                                  onNextPoint: handsFree.on ? { handsFree.requestNext() } : nil,
                                  voiceStopped: handsFree.on ? nil : handsFree.freshNotice(),
                                  onStopShown: { handsFree.noticeShown() }) {
                    let queued = form.submitted
                    // A point saved by the Submit button counts too, as one saved by voice (that also closes here). An edit of
                    // an existing record is not a new point, and Android does not count it.
                    handsFree.formClosed(submitted: queued, isEdit: form.setup.editing != nil)
                    formModel = nil
                    // Online, the record goes out at once and the point draws: no note. Offline it says it is waiting.
                    if queued && !connectivity.online { showQueuedNote() }
                    Task { await refreshAfterForm(queued: queued) }
                }
            }
        }
        .sheet(isPresented: $showDrafts, onDismiss: {
            if let picked = pickedDraft {
                pickedDraft = nil
                if let at = picked.center { model.send(.centerAboveSheet(at)) }
                previewDraft = picked
                return
            }
            resumeAfterSheet()
        }) {
            if let support {
                DraftsSheet(drafts: drafts,
                            open: { draft in
                                if draft.center != nil { pickedDraft = draft } else { reopen.request(draft.id) }
                                showDrafts = false
                            },
                            discard: { id in
                                Task { await support.discardDraft(id); await loadDrafts() }
                            })
                    .presentationDetents([.medium, .large])
            }
        }
        .sheet(item: $previewDraft, onDismiss: {
            if !pendingChoices.isEmpty { showPendingChoices(); return }
            if let p = pendingAfterPreview {
                pendingAfterPreview = nil
                openDetails(layerId: p.layerId, globalId: p.globalId)
                return
            }
            resumeAfterSheet()
        }) { draft in
            draftSheet(draft)
        }
    }

    var body: some View {
        withDetails
            .sheet(isPresented: $showList, onDismiss: { listSheetLeft() }) { listSheet }
            .sheet(isPresented: $showDownload) { downloadSheet }
            .alert(Text(draftIssue == .layerGone ? "draft_layer_gone_title" : "draft_needs_download_title"),
                   isPresented: Binding(get: { draftIssue != nil }, set: { if !$0 { draftIssue = nil } })) {
                // Offline there is nothing to offer but the reason, and a removed layer does not come back by downloading; the draft stays.
                if draftIssue == .needsDownload, connectivity.online { Button("draft_needs_download_action") { showDownload = true } }
                Button("dialog_cancel", role: .cancel) {}
            } message: {
                if draftIssue == .layerGone { Text("draft_layer_gone_body") }
                else if connectivity.online { Text("draft_needs_download_body") } else { Text("draft_needs_download_offline") }
            }
            .onChange(of: viewArea) { _ in refreshList() }
            .onChange(of: model.visible) { _ in refreshList() }
            .onChange(of: showList) { open in
                if open { listHere = currentFix(); refreshList() } else { listPickedShape = nil }
            }
            .onChange(of: connectivity.online) { _ in refreshList() }
            .onChange(of: model.state) { _ in refreshList() }
            .onReceive(listModel.$picked) { id in listPickedShape = listModel.rows.first { $0.id == id }?.geometry }
            .onReceive(support?.location.fixes ?? Empty<GpsFix?, Never>().eraseToAnyPublisher()) { _ in listFixMoved() }
            .onChange(of: anySheetUp) { alerts.setSheet($0) }
            .onAppear { handsFree.alerts = alerts; alerts.setSheet(anySheetUp) }
            .modifier(HandsFreeHooks(state: handsFree, formOpen: formModel != nil, covered: formModel != nil || showScan, alerts: alerts))
    }

    /// The drafts chip in the header, kept out of the header's builder so the compiler checks it on its own.
    private var draftsChipButton: some View {
        let count: String = String(drafts.count)
        return Button { showDrafts = true } label: {
            StatusChip(text: "", tone: .neutral, icon: FieldIcons.clipboardList, verbatim: count)
                .frame(minHeight: Spacing.touchTarget)
        }
        .accessibilityLabel(Text("collection_drafts_title"))
    }

    /// A form or the scanner has finished leaving. The sheet state is passed along, because what the cover's closing opened
    /// (the parent's details) is not yet in what the hands-free session knows.
    private func coverLeft() {
        let still = formModel != nil || showScan
        // What the cover's closing opened (a related record's form reopens the parent's details) is told first, so the
        // map is never seen as quiet in between.
        alerts.setSheet(anySheetUp)
        handsFree.coverDismissed(stillCovered: still)
    }

    /// Any sheet of the map is on screen. A stop message waits for them all: an alert from under a sheet is dropped.
    private var anySheetUp: Bool {
        showMore || !tapChoices.isEmpty || showRecent || showDrafts || previewDraft != nil || showList || showDownload
            || shown != nil || showLayers || showTrace
    }

    private var withDetails: some View {
        screen
        .sheet(item: Binding(get: { shown }, set: { if $0 == nil { shown = nil; detailsTap += 1 } }), onDismiss: { detailsSheetLeft() }) { phase in
            detailsContent(phase)
        }
        .sheet(isPresented: $showLayers, onDismiss: {
            // Opened once the sheet has left, so two sheets are never on screen together.
            let choice = moreChoice
            moreChoice = nil
            switch choice {
            case .downloadArea?: showDownload = true
            case .collectionPage?, .offlineAreas?: openCollectionScreen(choice)
            default: break
            }
        }) {
            if case .ready(let content) = model.state {
                LayersSheet(content: content, model: model, online: connectivity.online, previews: previews,
                            onOfflineMaps: { choice in moreChoice = choice; showLayers = false })
                    .presentationDetents([.medium, .large])
            }
        }
        .onChange(of: anySheetUp) { open in
            // UI tests: listening stops while a sheet is up, to check the stop message waits for it.
            if open, UITestSeam.isActive, ProcessInfo.processInfo.environment["GG_UITEST_LOCATION"] == "ask_with_sheet" {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1) { askLocateDialog(.restricted) }
            }
            if open, UITestSeam.isActive, ProcessInfo.processInfo.environment["GG_UITEST_VOICE"] == "stop_with_sheet" {
                DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { handsFree.micStopped(.unavailable) }
            }
        }
        .task {
            await model.load()
            if openDownload, !openedDownload, case .ready = model.state { openedDownload = true; showDownload = true }
            await startCapture()
            await loadDrafts()
            await model.connectionChanged(online: connectivity.online)
        }
        .onChange(of: connectivity.online) { online in
            Task { await model.connectionChanged(online: online) }
        }
        // The receiver is read only while the map is on screen and the app is in front.
        .onAppear { takeLocation() }
        .onDisappear { dropLocation() }
        .onChange(of: scenePhase) { phase in
            if phase == .active { takeLocation() } else { dropLocation() }
        }
        // A pass of the outbox finished: sent features are now cached ones, so the map reads again.
        .onChange(of: app.syncGeneration) { _ in
            Task { await model.reloadContent() }
            refreshList()
        }
    }

    // MARK: Records in view

    private func currentFix() -> LatLon? {
        guard let support, let f = PhotoSupport.usableFix(support.location.fix, permission: support.location.permission) else { return nil }
        return LatLon(lat: f.lat, lon: f.lon)
    }

    /// Look at the view again for the list: the map moved, a layer was switched, the connection or the data changed.
    private func refreshList() {
        guard showList, case .ready(let content) = model.state else { return }
        listModel.update(content: content, area: viewArea, visible: model.visible, here: listHere, online: connectivity.online, refresh: app.syncGeneration)
    }

    /// The phone moved: the distances are worked out again once it has gone 10 m, not on every fix.
    private func listFixMoved() {
        guard showList else { return }
        let now = currentFix()
        if let old = listHere, let now, RecordsInView.metres(old, now) < 10 { return }
        if listHere == nil && now == nil { return }
        listHere = now
        refreshList()
    }

    private var listSheet: some View {
        RecordsInViewSheet(
            model: listModel,
            onClose: { showList = false },
            onZoom: { r in zoomToListed(r) },
            onBack: { goBackToPreviousView() },
            onDetails: { r in
                if r.bbox.count == 4, r.bbox[0] == r.bbox[2], r.bbox[1] == r.bbox[3] { model.send(.centerAboveSheet(r.center)) }
                pendingDetails = (r.layerId, r.globalId)
                reopenList = true
                showList = false
            },
            onNavigate: { r in
                pendingNavigate = NavigateSession(title: r.title, geometry: r.geometry)
                showList = false
            })
            .presentationDetents([.medium, .large])
            .solidSheetBackground()
            .mapStaysTouchable(upThrough: .medium)
            .listScrollsAtHalfHeight()
    }

    /// "Download this area": the box is the part of the map above the sheet.
    @ViewBuilder private var downloadSheet: some View {
        if case .ready(let content) = model.state {
            PhoneAreaSheet(model: app.phoneAreaModel(for: content.collectionId), box: downloadBox,
                           online: connectivity.online, onClose: { showDownload = false })
                .presentationDetents([.medium, .large])
                .solidSheetBackground()
                .mapStaysTouchable(upThrough: .medium)
        }
    }

    /// The trace is on and the collection has a network to trace.
    private var traceActive: Bool { showTrace && collectionNetworkId != nil }

    /// While the trace is on a tap on the map picks the spot to trace; otherwise nil, and a tap opens a feature.
    private var traceTapHandler: ((NetworkTap) -> Void)? {
        // Not while a feature is being moved or placed: that tap belongs to it, and must not change the answer.
        guard traceActive, moving == nil, capture == nil || capture?.phase == .idle else { return nil }
        return { tap in traceTap = tap }
    }

    /// The trace panel across the bottom of the map: search, edit and capture stay on the map above it. It stays in the
    /// view (so its answer is kept) but takes no room while a feature is being placed or moved.
    @ViewBuilder private var tracePanel: some View {
        if traceActive, let nid = collectionNetworkId {
            let hidden = moving != nil || (capture != nil && capture?.phase != .idle)
            MapTracePanel(
                networkId: nid, tap: traceTap, overlay: $traceOverlay, layers: Set(collectionLayerKeys),
                onClose: { showTrace = false; traceTap = nil; traceOverlay = .empty },
                onShow: { model.send(.center(LatLon(lat: $0.lat, lon: $0.lon))) },
                onOpenRecord: { layerId, valve in
                    // The valve's record opens over this same map, where an inspection or exercising note can be added.
                    model.send(.centerAboveSheet(LatLon(lat: valve.lat, lon: valve.lon)))
                    openDetails(layerId: layerId, globalId: valve.id)
                })
                .background(GeometryReader { Color.clear.preference(key: TraceHeightKey.self, value: hidden ? 0 : $0.size.height) })
                .frame(height: hidden ? 0 : nil, alignment: .top)
                .clipped()
                .opacity(hidden ? 0 : 1)
                .allowsHitTesting(!hidden)
                .frame(maxHeight: .infinity, alignment: .bottom)
        }
    }

    private func openCollectionScreen(_ choice: MoreChoice?) {
        guard case .ready(let content) = model.state else { return }
        handsFree.end()
        router.push(choice == .offlineAreas ? .offlineAreas(collectionId: content.collectionId) : .collection(id: content.collectionId))
    }

    private var downloadBox: [Double]? {
        guard let a = viewArea else { return nil }
        return [max(a.west, -180), max(a.south, -90), min(a.east, 180), min(a.north, 90)]
    }

    /// A point is centred in the part of the map above the sheet; a line or an area is fitted into it.
    private func zoomToListed(_ r: ViewRecord) {
        // The first Zoom keeps the view it left, so a second Zoom still goes back to where the person began.
        if listModel.previous == nil, let at = model.center {
            listModel.previous = PreviousView(center: at, zoom: model.cameraZoom, heading: model.cameraHeading,
                                              query: listModel.query, sort: listModel.sort, picked: listModel.picked)
        }
        if r.bbox.count == 4, r.bbox[0] == r.bbox[2], r.bbox[1] == r.bbox[3] {
            model.send(.centerAboveSheet(r.center))
        } else if r.bbox.count == 4 {
            model.zoom(toBounds: r.bbox, aboveSheet: true)
        }
    }

    /// Back to the view, the search, the sort and the picked row the list had before Zoom.
    private func goBackToPreviousView() {
        guard let before = listModel.previous else { return }
        model.send(.restore(before.center, zoom: before.zoom, heading: before.heading))
        listModel.query = before.query
        listModel.sort = before.sort
        listModel.picked = before.picked
        listModel.scrollBackTo = before.picked.map { .init(id: $0, afterReads: listModel.reads) }
        listModel.previous = nil
    }

    /// The list has left: carry out what it asked for (open details, or walk to the record).
    private func listSheetLeft() {
        // Closed for good (not stepped aside for details, a walk or a choice): the saved view goes with it.
        if pendingDetails == nil && pendingNavigate == nil && !reopenList { listModel.previous = nil }
        if !pendingChoices.isEmpty { showPendingChoices(); return }
        if let p = pendingDetails {
            pendingDetails = nil
            openDetails(layerId: p.layerId, globalId: p.globalId)
            if shown == nil { reopenList = false }
            return
        }
        if let n = pendingNavigate {
            pendingNavigate = nil
            navigating = n
        }
    }

    /// Live or offline copy: what the map is drawn from, and a tap flips it (or opens the page that downloads it).
    @ViewBuilder
    private func modePill(_ content: MapContent) -> some View {
        let pill = MapPill.of(online: connectivity.online, live: content.onlineOnly, downloaded: content.downloaded,
                              lostConnection: model.lostConnection)
        if let pill {
            Button { pillTapped(pill, content) } label: {
                StatusChip(text: LocalizedStringKey(pill.label), tone: pill.tone, icon: pill.live ? FieldIcons.cloudDownload : FieldIcons.cloudOff)
            }
            .buttonStyle(.plain)
            .disabled(pill.tap == .none)
            .accessibilityHint(Text(LocalizedStringKey(pill.hint)))
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    private func pillTapped(_ pill: MapPill, _ content: MapContent) {
        switch pill.tap {
        case .openCollection: handsFree.end(); router.push(.collection(id: content.collectionId))
        case .showCopy: Task { await model.setViewLive(false) }
        case .showLive: Task { await model.setViewLive(true) }
        case .none: break
        }
    }

    /// What sits over the map: the move panel while a shape is moved, else the placing controls.
    @ViewBuilder
    private var captureLayer: some View {
        if let support, let session = moving {
            MoveOverlay(model: session.model, location: support.location, center: model.center,
                        onDone: { finishMove(session) }, onCancel: { moving = nil })
        } else if let capture, let support {
            CaptureOverlay(model: capture, location: support.location, center: model.center, snapProbe: snapProbe, bottomLift: traceHeight, onShow: { model.send(.center($0)) },
                           onOpenCollection: { id in
                               // The map of that collection carries the shape on by itself when it opens.
                               app.resumeShapeFor = id
                               router.pop()
                               router.push(.map(collectionId: id))
                           })
        }
    }

    /// The details sheet has left: open what it asked for (the move panel or the edit form).
    private func detailsSheetLeft() {
        if !pendingChoices.isEmpty { showPendingChoices(); return }
            // Back to the list it was opened from, unless the sheet asked for an edit, a move, a related record or a walk.
            let wantsList = reopenList
            reopenList = false
            if wantsList, editRequest == nil, moveRequest == nil, addRelatedRequest == nil, navigating == nil {
                showList = true
                return
            }
            // The form opens once the sheet has left, so a cover is never presented over one that is still leaving.
            guard let support, case .ready(let content) = model.state else { return }
            if let details = moveRequest, let layerId = details.layerId {
                moveRequest = nil
                Task {
                    captureError = nil
                    if let m = await support.makeMove(content.collectionId, layerId, details.globalId) {
                        moving = MoveSession(model: m, layerId: layerId, globalId: details.globalId)
                        sketchWatch.follow(m)
                    } else {
                        captureError = String(localized: "details_missing")
                    }
                }
                return
            }
            if let add = addRelatedRequest, let layerId = add.details.layerId {
                addRelatedRequest = nil
                Task {
                    captureError = nil
                    do {
                        formModel = try await building { try await support.makeRelated(content.collectionId, add.link, layerId, add.details.globalId, add.details.title, add.details.geometry) }
                        relatedReturn = (layerId, add.details.globalId)
                    } catch { captureError = error.localizedDescription }
                }
                return
            }
            guard let details = editRequest, let layerId = details.layerId else { return }
            editRequest = nil
            Task {
                captureError = nil
                do { formModel = try await building { try await support.makeEdit(content.collectionId, layerId, details.globalId) } } catch { captureError = error.localizedDescription }
            }
    }

    /// A tap that landed on features: one opens its details at once, several ask which was meant.
    private func tappedFeatures(_ hits: [TapHit]) {
        // A map opened only to place a point has no details, edits or other screens to open.
        guard picker == nil, moving == nil, capture?.phase == .idle || capture == nil else { return }
        if hits.count == 1, let one = hits.first { openDetails(layerId: one.layerId, globalId: one.globalId); return }
        // A new tap starts over: the rows are named as they come into view (see `nameHit`), so nothing is read for rows
        // nobody scrolls to, and a sheet that closes or is replaced stops its own reads.
        tapContext = nil
        if let support, case .ready(let content) = model.state {
            let id = content.collectionId
            tapContext = Task { await support.summaryContext(id) }
        }
        presentChoices(hits)
    }

    /// Name one row of the "What is here" list the way the records-in-view list does (its title, then its first answers)
    /// and draw its dot as the record itself is drawn. Called when the row comes into view and cancelled when it leaves,
    /// so only the rows being looked at are read. It reads only the record: nothing of the details sheet.
    private func nameHit(_ hit: TapHit) async {
        guard !hit.named, let support, let tapContext, case .ready(let content) = model.state else { return }
        let context = await tapContext.value
        if Task.isCancelled { return }
        let found = await support.summary(context, content.collectionId, hit.layerId, hit.globalId)
        if Task.isCancelled { return }
        let spec = content.layers.first { $0.id == hit.layerId }
        func apply(_ list: inout [TapHit]) {
            guard let i = list.firstIndex(where: { $0.id == hit.id }) else { return }
            list[i].named = true
            guard let found else { return }
            // A record with no answer to name it by falls back to its layer's name: that stays the one line.
            if let t = found.title, t != list[i].layerTitle { list[i].label = t }
            list[i].extras = found.extras
            list[i].geometry = found.geometry
            if let spec { list[i].symbol = RecordSymbols.of(spec, found.properties) }
        }
        apply(&tapChoices)
        apply(&pendingChoices)
    }

    /// Several features under one tap. Two sheets never share the screen: the records list or a details sheet steps
    /// aside first, and the choices come up when it has left.
    private func presentChoices(_ hits: [TapHit]) {
        if showList {
            pendingChoices = hits
            showList = false
        } else if shown != nil {
            pendingChoices = hits
            shown = nil
        } else if previewDraft != nil {
            pendingChoices = hits
            previewDraft = nil
        } else {
            tapChoices = hits
        }
    }

    /// A point is centred in the part of the map above the sheet; a line or an area is fitted into it. The first Zoom
    /// keeps the view it left, so Back brings the person to where they began.
    private func zoomToTapped(_ hit: TapHit) {
        guard let geometry = hit.geometry,
              let box = GeoBounds.ofFeatures([.object(["geometry": geometry])]) else { return }
        if tapBack == nil, let at = model.center { tapBack = (at, model.cameraZoom, model.cameraHeading) }
        if box[0] == box[2], box[1] == box[3] {
            model.send(.centerAboveSheet(LatLon(lat: box[1], lon: box[0])))
        } else {
            model.zoom(toBounds: box, aboveSheet: true)
        }
    }

    /// Zoom on the details sheet: the same framing as the lists, with the sheet left open.
    private func zoomToShown(_ details: FeatureDetails) {
        guard let geometry = details.geometry,
              let box = GeoBounds.ofFeatures([.object(["geometry": geometry])]) else { return }
        if box[0] == box[2], box[1] == box[3] {
            model.send(.centerAboveSheet(LatLon(lat: box[1], lon: box[0])))
        } else {
            model.zoom(toBounds: box, aboveSheet: true)
        }
    }

    /// Back to the view the map had before the last Zoom from the "What is here" list.
    private func goBackFromTapped() {
        guard let before = tapBack else { return }
        model.send(.restore(before.center, zoom: before.zoom, heading: before.heading))
        tapBack = nil
    }

    /// The sheet that was in the way has left: show the choices it made room for. A list that was waiting to come back
    /// behind the replaced details stays shut, since the person has moved on to another spot.
    private func showPendingChoices() {
        reopenList = false
        pendingAfterPreview = nil
        tapChoices = pendingChoices
        pendingChoices = []
    }

    /// A tap on a feature, unless a new one is being placed (the map is for placing then).
    private func openDetails(layerId: String, globalId: String, trail: DetailsTrail = .empty) {
        guard moving == nil, capture?.phase == .idle || capture == nil, let support, case .ready(let content) = model.state else { return }
        // Two sheets never share the screen: the list steps aside and comes back when the details leave.
        if showList {
            pendingDetails = (layerId, globalId)
            reopenList = true
            showList = false
            return
        }
        // The draft preview steps aside the same way, and the details open when it has left.
        if previewDraft != nil {
            pendingAfterPreview = (layerId, globalId)
            previewDraft = nil
            return
        }
        detailsTrail = trail
        detailsTap += 1
        let mine = detailsTap
        shown = .loading
        Task {
            let found = await support.details(content.collectionId, layerId, globalId)
            // A quicker second tap wins; a late answer to the first is dropped.
            guard mine == detailsTap else { return }
            if let found { shown = .found(found) } else { shown = support.detailsUnreachable() ? .unreachable(layerId, globalId) : .missing }
        }
    }

    /// Queue the delete of the feature on the sheet, then close it and draw the map without it.
    private func deleteShown(_ details: FeatureDetails) {
        guard let support, case .ready(let content) = model.state, let layerId = details.layerId else { return }
        Task {
            do {
                try await support.delete(content.collectionId, layerId, details.globalId)
                // A related record that was deleted: back on the feature it belonged to, which no longer lists it.
                let back = detailsTrail.back
                shown = nil
                support.syncSoon()
                await model.reloadContent()
                if let back { openDetails(layerId: back.step.layerId, globalId: back.step.globalId, trail: back.rest) }
            } catch {
                captureError = error.localizedDescription
            }
        }
    }

    @ViewBuilder
    private func draftSheet(_ draft: DraftSummary) -> some View {
        let discard = {
            previewDraft = nil
            Task { await support?.discardDraft(draft.id); await loadDrafts() }
        }
        if let details = draft.details {
            // The same sheet as a saved feature: where it is, its fields, and Edit to carry on filling it in.
            FeatureDetailsSheet(details: details, onClose: { previewDraft = nil }, onDelete: discard,
                                onEdit: { reopen.request(draft.id); previewDraft = nil })
                .presentationDetents([.height(320), .large])
                .mapStaysTouchable(upThrough: .height(320))
        } else {
            DraftPreviewSheet(draft: draft, onContinue: { reopen.request(draft.id); previewDraft = nil },
                              onDiscard: discard, onClose: { previewDraft = nil })
                .presentationDetents([.height(220), .medium])
                .mapStaysTouchable(upThrough: .height(220))
        }
    }

    /// What the details sheet shows for a tap: the feature, or why there is none.
    @ViewBuilder
    private func detailsContent(_ phase: DetailsPhase) -> some View {
        switch phase {
        case .found(let details):
                FeatureDetailsSheet(details: details, onClose: { shown = nil }, onDelete: { deleteShown(details) },
                                    onEdit: { editRequest = details; shown = nil }, onMove: { moveRequest = details; shown = nil },
                                    onNavigate: { navigating = NavigateSession(title: details.title, geometry: details.geometry); shown = nil },
                                    onZoom: { zoomToShown(details) },
                                    onAddRelated: { link in addRelatedRequest = (details, link); shown = nil },
                                    onOpenRelated: { link, row in
                                        guard let layerId = details.layerId else { return }
                                        openDetails(layerId: "\(link.dataLayerId)/\(link.childLayerKey)", globalId: row.globalId,
                                                    trail: detailsTrail.opening(from: .init(layerId: layerId, globalId: details.globalId, title: details.title)))
                                    },
                                    parentTitle: detailsTrail.parentTitle,
                                    onBack: detailsTrail.back.map { back in { openDetails(layerId: back.step.layerId, globalId: back.step.globalId, trail: back.rest) } })
                    .presentationDetents([.medium, .large])
            case .unreachable(let layerId, let globalId):
                VStack(spacing: Spacing.s16) {
                    Text("details_unreachable_title").font(FieldFont.body).foregroundStyle(Contour.ink)
                        .multilineTextAlignment(.center)
                    Text("details_unreachable_body")
                        .font(FieldFont.caption).foregroundStyle(Contour.muted).multilineTextAlignment(.center)
                    HStack(spacing: Spacing.s16) {
                        Button { openDetails(layerId: layerId, globalId: globalId) } label: { Text("details_try_again") }
                        Button { shown = nil } label: { Text("details_close") }
                    }
                }
                .padding(Spacing.s24).frame(maxWidth: .infinity)
                .background(Contour.surface1.ignoresSafeArea())
                .presentationDetents([.height(240)])
            case .loading, .missing:
                VStack(spacing: Spacing.s16) {
                    Text(phase == .loading ? "details_loading" : "details_missing").font(FieldFont.body).foregroundStyle(Contour.ink)
                        .multilineTextAlignment(.center)
                    if phase == .missing, let why = support?.detailsFailure() {
                        Text(verbatim: why).font(FieldFont.caption).foregroundStyle(Contour.muted).multilineTextAlignment(.center)
                    }
                    Button { shown = nil } label: { Text("details_close") }
                }
                .padding(Spacing.s24).frame(maxWidth: .infinity)
                .background(Contour.surface1.ignoresSafeArea())
                .presentationDetents([.height(220)])
            }
    }

    /// After a related record's form closes: back on the feature it was for, with the record on top.
    private func reopenParent() {
        guard let back = relatedReturn else { return }
        relatedReturn = nil
        openDetails(layerId: back.layerId, globalId: back.globalId)
    }

    /// Open the form for the draft picked once its sheet has finished leaving.
    private func resumeAfterSheet() {
        guard let id = reopen.sheetDismissed(), let support else { return }
        Task {
            captureError = nil
            do { formModel = try await building { try await support.resumeDraft(id) } }
            catch is DraftNeedsDownload { draftIssue = .needsDownload }
            catch is DraftLayerGone { draftIssue = .layerGone }
            catch { captureError = error.localizedDescription }
            await loadDrafts()
        }
    }

    private func loadDrafts() async {
        guard let support, case .ready(let content) = model.state else { return }
        drafts = await support.drafts(content.collectionId)
        if drafts.isEmpty { showDrafts = false }
    }

    /// After a form closes: the drafts list changed, and a queued insert should now draw on the map.
    private func refreshAfterForm(queued: Bool) async {
        if queued { support?.syncSoon() }
        await loadDrafts()
        await model.reloadContent()
    }

    /// What the scanner found, acted on once its cover has left: open the feature (centred above the sheet), or start a
    /// new one with the code in its barcode question.
    private func afterScan() {
        guard let outcome = scanPending else { return }
        scanPending = nil
        if case .found(let hits) = outcome.result, hits.count == 1, let one = hits.first {
            runScanNext(.open(one))
        } else {
            scanShown = outcome
        }
    }

    /// Acts on what the person chose from a scan's answer.
    private func runScanNext(_ next: ScanNext) {
        switch next {
        case .open(let hit):
            if let lat = hit.lat, let lon = hit.lon { model.send(.centerAboveSheet(LatLon(lat: lat, lon: lon))) }
            openDetails(layerId: "\(hit.dataLayerId)/\(hit.layerKey)", globalId: hit.globalId)
        case .addNew(let code):
            scanForNew = code
            Task { @MainActor in
                support?.location.requestPermission()
                capture?.start()
            }
        case .again:
            // Wait for the dialog or sheet to finish leaving before the scanner covers the map again.
            Task { @MainActor in
                try? await Task.sleep(nanoseconds: 500_000_000)
                showScan = true
            }
        }
    }

    private func showQueuedNote() {
        savedNote = true
        Task {
            try? await Task.sleep(nanoseconds: 3_000_000_000)
            savedNote = false
        }
    }

    private static var assistiveTechIsOn: Bool { UIAccessibility.isVoiceOverRunning || UIAccessibility.isSwitchControlRunning }

    /// + and - at the top trailing edge, under the header.
    private var zoomStack: some View {
        VStack(spacing: Spacing.s8) {
            MapControl(icon: FieldIcons.plus, label: "map_zoom_in") { model.send(.zoomIn) }
                .accessibilityIdentifier("map.zoom_in")
            MapControl(icon: FieldIcons.minus, label: "map_zoom_out") { model.send(.zoomOut) }
                .accessibilityIdentifier("map.zoom_out")
        }
        .padding(Spacing.s12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: settings.leftHanded ? .topLeading : .topTrailing)
    }

    /// Compass, Layers and Locate, just above the Add button on the hand's side (Android's thumb stack). While a feature
    /// is being placed they lift above the placing bar, so Locate is there when placing at the crosshair.
    private var thumbStack: some View {
        VStack(spacing: Spacing.s8) {
            if picker == nil && collectionNetworkId != nil {
                MapControl(icon: FieldIcons.route, label: "map_trace") {
                    if showTrace { showTrace = false; traceTap = nil; traceOverlay = .empty } else { showTrace = true }
                }
                .overlay(Circle().stroke(Contour.accent, lineWidth: showTrace ? 3 : 0))
                .accessibilityIdentifier("map.trace")
            }
            CompassControl(compass: model.compass) { model.send(.resetNorth) }
            if picker == nil {
                MapControl(icon: FieldIcons.table, label: "map_list") { showList = true }
                    .accessibilityIdentifier("map.list")
                MapControl(icon: FieldIcons.layers, label: "map_layers") { showLayers = true }
            }
            MapControl(icon: FieldIcons.locateFixed, label: "map_locate") {
                if let picker { if let at = picker.fix() { model.send(.center(at)) } } else { locate() }
            }
        }
        .padding(.horizontal, Spacing.s16 + (Spacing.fab - Spacing.touchTarget) / 2)
        .padding(.bottom, placingBarHeight > 0 ? placingBarHeight + Spacing.s8 : Spacing.s16 + traceHeight + Spacing.fab + Spacing.s12)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: settings.leftHanded ? .bottomLeading : .bottomTrailing)
    }

    /// The location alert goes through the queue like every other: it is shown when nothing covers the map, and dropped
    /// if location has been turned on by then.
    private func askLocateDialog(_ d: LocationAlert) {
        alerts.add(.location(d), stillNeeded: { [self] in
            guard let support else { return false }
            // UI tests: location is off (or about to be said so) whatever the simulator's permission is.
            if UITestSeam.isActive {
                let env = ProcessInfo.processInfo.environment
                if env["GG_UITEST_LOCATION"] != nil || env["GG_UITEST_VOICE"] == "stop_with_locate_dialog" { return true }
            }
            switch support.location.permission {
            case .denied, .approximateOnly, .restricted: return true
            default: return false
            }
        })
    }

    private var alertTitle: String {
        switch alerts.current {
        case .location?: return String(localized: "capture_settings_title")
        case .voice(_, let stop)?: return String(localized: stop ? "voice_problem_stopped_title" : "voice_problem_title")
        case nil: return ""
        }
    }

    private var alertOpensSettings: Bool {
        switch alerts.current {
        case .location(let d)?: return d == .settings
        case .voice(let p, _)?: return p.opensSettings
        case nil: return false
        }
    }

    private var alertCloseKey: String.LocalizationValue {
        if case .location? = alerts.current { return "capture_permission_not_now" }
        return "voice_problem_close"
    }

    @ViewBuilder private var alertMessage: some View {
        switch alerts.current {
        case .location?: Text("capture_settings_body")
        case .voice(let p, _)?: Text(p.message)
        case nil: EmptyView()
        }
    }

    /// Centre the map on the phone. With no fresh fix yet it waits for the next one (a tap right after the map opens
    /// still works). A permission to ask for is asked for; a refused or coarse one is explained before Settings.
    private func locate() {
        guard let support else { return }
        switch support.location.permission {
        case .notDetermined:
            support.location.requestPermission()
            pendingLocate = true
        case .denied, .approximateOnly: askLocateDialog(.settings)
        case .restricted: askLocateDialog(.restricted)
        // UI tests: location is off, whatever the simulator says.
        case .granted where UITestSeam.isActive && ProcessInfo.processInfo.environment["GG_UITEST_LOCATION"] == "restricted":
            askLocateDialog(.restricted)
        case .granted:
            if let fix = PhotoSupport.usableFix(support.location.fix, permission: .granted) {
                model.send(.center(LatLon(lat: fix.lat, lon: fix.lon)))
            } else {
                pendingLocate = true
            }
        }
    }

    /// The next fix, or the answer to the permission prompt, finishes a Locate that was waiting.
    private func finishPendingLocate(_ fix: GpsFix?) {
        guard pendingLocate, let support, let fix = PhotoSupport.usableFix(fix, permission: support.location.permission) else { return }
        pendingLocate = false
        model.send(.center(LatLon(lat: fix.lat, lon: fix.lon)))
    }

    private func takeLocation() {
        guard let support, locationHold == nil else { return }
        locationHold = support.location.hold()
        // The device's stricter setting may have changed since the map opened.
        if let capture { Task { await capture.setRequirement(collectionM: collectionRequiredM, userM: support.userRequiredM()) } }
    }

    private func dropLocation() {
        locationHold?.release()
        locationHold = nil
    }

    /// Save the moved shape once the engine accepts it, then draw the map with it.
    private func finishMove(_ session: MoveSession) {
        guard let support, case .ready(let content) = model.state else { return }
        Task {
            guard let shape = await session.model.finish() else { return }
            do {
                try await support.saveMove(content.collectionId, session.layerId, session.globalId, shape)
                moving = nil
                support.syncSoon()
                await model.reloadContent()
            } catch {
                captureError = error.localizedDescription
            }
        }
    }

    private var sketchJSON: String {
        _ = sketchWatch.changes
        // A path or area being drawn over a form is the only thing on the map's sketch.
        if picker?.buffer != nil { return BufferAnswer.sketchJSON(bufferPlaced) }
        if let route = picker?.route {
            // The road the portal drew shows only while the stops and way of travelling are the ones it was drawn for.
            let drawn = RouteAnswer.sameAs(route.start, stops: routeStops, profile: routeProfile) ? route.start?.line : nil
            return RouteAnswer.sketchJSON(routeStops, road: drawn, selected: routeSelected)
        }
        if let shape = picker?.shape { return CaptureSketch.geoJSON(shape.kind, shapePoints) }
        if let shape = previewDraft?.geometry {
            let feature = JSONValue.object(["type": .string("Feature"), "properties": .object([:]), "geometry": shape])
            return JSONValue.object(["type": .string("FeatureCollection"), "features": .array([feature])]).jsonString
        }
        if let m = moving?.model { return CaptureSketch.moving(m.edit.kind, m.edit.vertices, picked: m.edit.selected) }
        // The record picked in the list is outlined, so it can be told from its neighbours.
        if showList, shown == nil, let shape = listPickedShape {
            let feature = JSONValue.object(["type": .string("Feature"), "properties": .object([:]), "geometry": shape])
            return JSONValue.object(["type": .string("FeatureCollection"), "features": .array([feature])]).jsonString
        }
        // The feature whose details are open is drawn over the map so it can be told from its neighbours.
        if capture?.phase != .placing, case .found(let details)? = shown, let shape = details.geometry {
            let feature = JSONValue.object(["type": .string("Feature"), "properties": .object([:]), "geometry": shape])
            return JSONValue.object(["type": .string("FeatureCollection"), "features": .array([feature])]).jsonString
        }
        guard let capture, let t = capture.template else { return CaptureSketch.empty }
        return CaptureSketch.geoJSON(t.kind, capture.vertices)
    }

    /// Wire capture to this collection once its layers are known: which layers take a new feature, and the
    /// collection's GPS requirement. Without a support bundle (a preview or a test) the map is view only.
    @MainActor
    private func startCapture() async {
        guard capture == nil, let support, case .ready(let content) = model.state else {
            MapOpenLog.note("capture: not started (already set up, no capture support, or the map is not ready)")
            return
        }
        let started = Date()
        MapOpenLog.note("capture: reading the layers for \(content.collectionId)")
        let setup = await support.setup(content.collectionId)
        MapOpenLog.note("capture: layers read, \(setup.templates.count) can be added to (\(MapOpenLog.ms(since: started)) ms)")
        collectionRequiredM = setup.requiredM
        let collectionId = content.collectionId
        let m = support.makeModel { placed in
            // A placed feature opens its form, with its draft already written. A code scanned for it goes in once.
            let scanned = scanForNew
            scanForNew = nil
            // Hands-free: the point is on its way to a form from now until the form is up or has failed.
            handsFree.pointHandedToForm()
            Task {
                captureError = nil
                do { formModel = try await building { try await support.makeForm(placed, collectionId, scanned) } } catch {
                    captureError = error.localizedDescription
                    // No form is coming: the point is over, and what was said after it has nowhere to go.
                    handsFree.formPending = false
                    handsFree.mic.carry = nil
                }
                await loadDrafts()
            }
        }
        // Cancelling the placement lets go of a code scanned for it, so it never fills the next feature.
        m.onCancelled = { scanForNew = nil }
        let title = (try? await app.database.collection(id: collectionId))?.title
        m.setCollection(id: collectionId, name: title)
        m.setTemplates(setup.templates)
        // A shape the last run left half drawn is offered; one the person asked to carry on from another map continues here.
        await m.loadResumable()
        if app.resumeShapeFor == collectionId {
            app.resumeShapeFor = nil
            m.resume()
        }
        m.confirmLocation = setup.confirmLocation
        collectionNetworkId = setup.networkId
        collectionLayerKeys = setup.layerKeys
        MapOpenLog.note("capture: reading the accuracy rule (\(MapOpenLog.ms(since: started)) ms)")
        await m.setRequirement(collectionM: setup.requiredM, userM: support.userRequiredM())
        capture = m
        sketchWatch.follow(m)
        handsFree.bind(m)
        MapOpenLog.note("capture: ready, Add button \(setup.templates.isEmpty ? "hidden (nothing can be added)" : "shown") after \(MapOpenLog.ms(since: started)) ms")
    }

    /// What the pin in the form's map picker would snap to, as in the capture overlay.
    private var pickerSnap: Snapping.Hit? {
        guard settings.snapToFeatures, let c = model.center else { return nil }
        return snapProbe.hit(at: c, drawing: nil)
    }

    /// The More menu offers hands-free voice points on a collection that takes points, on a phone that can listen.
    private var canStartVoicePoints: Bool {
        guard picker == nil, !handsFree.on, let capture else { return false }
        // The UI tests have no on-device recognizer: the session runs without a microphone there.
        return (VoiceSupport.available || UITestSeam.isActive) && capture.templates.contains { $0.kind == .point }
    }

    /// A form is being built: the map counts as covered from now, so a voice stop that arrives meanwhile waits for the
    /// form to leave instead of colliding with its cover. It stays on once the cover is up (its dismissal turns it off).
    private func building<T>(_ make: () async throws -> T) async throws -> T {
        // An alert is on screen as hands-free opens a form (the person said "point" with the alert up): the form's cover
        // would be dropped over it. Going covered puts the alert back in the queue (nothing is lost, it is said after the
        // form), and the form waits for the alert's dismissal to finish before it presents. With the screen off, the
        // person is told something is waiting.
        let alertWasUp = alerts.current != nil
        if alertWasUp, !handsFree.visible {
            handsFree.mic.feedback.play(VoiceResult(writes: [], cue: .rejected, speak: "a message is waiting, open the app", line: "Message waiting"))
        }
        defer { if alertWasUp { handsFree.noteAlertWait() } }
        handsFree.covered = true
        handsFree.formsBuilding += 1
        defer { handsFree.formsBuilding -= 1 }
        do {
            let made = try await make()
            if alertWasUp { try? await Task.sleep(nanoseconds: 700_000_000) }
            return made
        } catch {
            // Another form (or the scanner) may be up: only turn it off when nothing is.
            handsFree.coverDismissed(stillCovered: formModel != nil || showScan)
            throw error
        }
    }

    private func startVoicePoints() {
        guard let capture else { handsFree.problem = .noPointLayer; return }
        handsFree.request(points: capture.templates.filter { $0.kind == .point }, capture: capture)
        // UI tests: the location alert is up when listening stops, to check the stop message waits behind it.
        if UITestSeam.isActive, ProcessInfo.processInfo.environment["GG_UITEST_VOICE"] == "stop_with_locate_dialog" {
            askLocateDialog(.restricted)
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { handsFree.micStopped(.unavailable) }
        }
    }

    /// The cross over the middle of the map and the panel that takes the spot (see `MapPicker`).
    private func pickerLayer(_ picker: MapPicker) -> some View {
        ZStack {
            Reticle(snapped: pickerSnap != nil).frame(width: 72, height: 72).allowsHitTesting(false)
            VStack(spacing: Spacing.s8) {
                Text("pick_map_hint").font(FieldFont.secondary).foregroundStyle(Contour.ink)
                HStack(spacing: Spacing.s8) {
                    Button { picker.onCancel() } label: { Text("capture_cancel").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("form.pickmap.cancel")
                    Button { if let at = snapProbe.snapped(model.center, enabled: settings.snapToFeatures, drawing: nil) { picker.onPick(at) } } label: { Text("pick_map_use").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent)
                        .disabled(model.center == nil)
                        .accessibilityIdentifier("form.pickmap.use")
                }
            }
            .padding(Spacing.s12)
            .background(.regularMaterial)
            .frame(maxHeight: .infinity, alignment: .bottom)
        }
    }

    /// Plain text while placing, moving or filling a form (as on Android): a stray tap would throw the half-drawn line away.
    private var titleMenuShown: Bool { picker == nil && moving == nil && formModel == nil && (capture == nil || capture?.phase == .idle) }

    /// The collections the title menu offers (Android `MapCollection` list): the ones on this phone and, online, the account's others.
    private var titleChoices: [TitleChoice] {
        switchable.sorted { $0.title.lowercased() < $1.title.lowercased() }.map { c in
            let online = !c.downloaded && !c.hasLayers
            let label = online ? "\(c.title) (\(String(localized: "map_online_only_tag")))" : c.title
            return TitleChoice(id: c.id, label: label)
        }
    }

    /// Open another collection's map in place of this one, so Back still goes to where this map was opened from.
    private func switchCollection(_ id: String) {
        guard id != collectionId else { return }
        handsFree.end()
        if !router.path.isEmpty { router.pop() }
        router.push(.map(collectionId: id))
    }

    private func loadSwitchable() async {
        let list = app.makeCollectionsViewModel()
        await list.reload()
        let online = connectivity.online
        switchable = list.catalogue.collections.filter { $0.hasMap && $0.entry != .form && ($0.downloaded || $0.hasLayers || online) }
    }

    private var title: String {
        if case .ready(let content) = model.state { return content.title }
        return String(localized: "screen_map")
    }
}

/// What a "What is here" row is named and drawn from.
struct RowSummaryContext {
    var layers: [LayerRecord] = []
    var fields: [String: String] = [:]
}

struct RowSummary {
    var title: String?
    var extras: [String]
    var properties: [String: JSONValue]
    var geometry: JSONValue?
}

/// What the map needs from the app to let a person add features: the receiver, a way to build the placing model,
/// and what the collection says about which layers take a feature and how accurate a point must be.
struct CaptureSupport {
    let location: LocationService
    let setup: (String) async -> (templates: [CaptureTemplate], requiredM: Double?, confirmLocation: Bool, networkId: String?, layerKeys: [String])
    let makeModel: @MainActor (@escaping (PlacedFeature) -> Void) -> CaptureModel
    /// The form for a placed feature on this collection.
    /// The third argument is a code scanned for an asset that was not found: a new record's first empty barcode question starts with it.
    let makeForm: (PlacedFeature, String, String?) async throws -> FormCaptureModel
    /// The details of a tapped feature, read from the device (a sent one or one still in the outbox).
    let details: (_ collectionId: String, _ layerId: String, _ globalId: String) async -> FeatureDetails?
    /// What the "What is here" rows need from the phone, read once per tap (the layers with their map titles and each
    /// layer's field list), so no row reads them again.
    let summaryContext: (_ collectionId: String) async -> RowSummaryContext
    /// A row's name, first answers and values: only the record itself. It reads this phone, and for a collection that is
    /// not downloaded the one feature from the portal, without touching the error state the details sheet shows, and
    /// without the related records, held files or photo service a details sheet builds.
    let summary: (_ context: RowSummaryContext, _ collectionId: String, _ layerId: String, _ globalId: String) async -> RowSummary?
    /// Why the last `details` call found nothing, when the portal said.
    let detailsFailure: () -> String?
    /// Whether it found nothing because the portal could not be reached, so the person can try again.
    let detailsUnreachable: () -> Bool
    /// Queue the delete of a feature (sent, or still in the outbox).
    let delete: (_ collectionId: String, _ layerId: String, _ globalId: String) async throws -> Void
    /// The form for a new related record of a feature: the table, the parent's id and its name for the banner.
    let makeRelated: (_ collectionId: String, _ link: RelatedLink, _ parentLayerId: String, _ parentId: String, _ parentTitle: String, _ parentGeometry: JSONValue?) async throws -> FormCaptureModel
    /// The form for a new record on a table of the collection (no place, no parent): a form-first collection's New survey.
    let makeTable: (_ collectionId: String, _ dataLayerId: String, _ layerKey: String) async throws -> FormCaptureModel
    /// The form to edit a feature's answers (sent, or still in the outbox).
    let makeEdit: (_ collectionId: String, _ layerId: String, _ globalId: String) async throws -> FormCaptureModel
    /// The model for moving a feature's shape, nil when it has none that can be moved.
    let makeMove: @MainActor (_ collectionId: String, _ layerId: String, _ globalId: String) async -> MoveModel?
    /// Queue the new shape of a feature (sent, or still in the outbox).
    let saveMove: (_ collectionId: String, _ layerId: String, _ globalId: String, _ geometry: JSONValue) async throws -> Void
    /// This account's unfinished features on the collection, newest first.
    let drafts: (String) async -> [DraftSummary]
    /// The form for a saved draft, with its answers, shape and fix.
    let resumeDraft: (String) async throws -> FormCaptureModel
    let discardDraft: (String) async -> Void
    /// Send the outbox in the background (a capture was just queued).
    let syncSoon: () -> Void
    let userRequiredM: @MainActor () -> Double?
}

/// One row of the Drafts list.
struct DraftSummary: Identifiable, Equatable {
    let id: String
    /// The layer's label, nil when the layer is no longer on the device.
    let layerLabel: String?
    let updatedAt: String
    /// Where the draft's shape is (the middle of its box), nil when it has none yet.
    var center: LatLon? = nil
    /// What the details sheet shows for it (answers read through the form), nil when its layer is not on the device.
    var details: FeatureDetails? = nil
    /// A name for it from its answers, nil when none reads as a name.
    var title: String? = nil
    /// Its look on the map, with its class when the layer is classified; nil when its layer has no map look.
    var symbol: RecordSymbol? = nil
    /// Its shape, drawn on the map while it is open.
    var geometry: JSONValue? = nil
}

/// A draft's place on the map with what it is, and the choice to carry on with it or throw it away. The map stays
/// visible behind it, so the person sees where the record is.
struct DraftPreviewSheet: View {
    let draft: DraftSummary
    let onContinue: () -> Void
    let onDiscard: () -> Void
    let onClose: () -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s12) {
            HStack {
                VStack(alignment: .leading, spacing: Spacing.s4) {
                    Text(verbatim: draft.layerLabel ?? String(localized: "collection_draft_unknown_layer")).font(FieldFont.title)
                    Text(verbatim: DraftSummary.when(draft.updatedAt)).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                }
                Spacer()
                Button(action: onClose) { FieldIcon(FieldIcons.x) }.buttonStyle(.plain)
            }
            Button(action: onContinue) { Text("map_continue_record").frame(maxWidth: .infinity) }
                .buttonStyle(.borderedProminent)
                .accessibilityIdentifier("draft.continue")
            Button(String(localized: "collection_draft_discard"), role: .destructive, action: onDiscard)
                .buttonStyle(.borderless)
        }
        .padding(Spacing.gutter)
        .background(Contour.surface1.ignoresSafeArea())
    }
}

/// MapLibre Native in SwiftUI. The style (basemap) is replaced when the choice changes; the collection's layers
/// are added again each time a style finishes loading, so a basemap swap never loses them.
/// A map opened only to place a point (the form's Location question): it opens on `start`, the person moves the map until
/// the cross is on the spot, and Use this spot hands back the middle. No capture, details or layers to edit.
struct MapPicker {
    var start: LatLon?
    /// The receiver's usable position for the Locate button, or nil with no fix.
    var fix: () -> LatLon? = { nil }
    let onPick: (LatLon) -> Void
    let onCancel: () -> Void
    /// Set for a path or area question: the map is then for drawing it (see `ShapeDraw`), not for picking one spot.
    var shape: ShapeDraw?
    /// Set for an area buffer question: the map is then for placing a point and a distance (see `BufferDraw`).
    var buffer: BufferDraw?
    /// Set for a route question: the map is then for planning stops and a way of travelling (see `RouteDraw`).
    var route: RouteDraw?
}

struct MapLibreView: UIViewRepresentable {
    let content: MapContent
    let choice: BasemapChoice
    let visible: Set<String>
    let zoomRequest: MapViewModel.ZoomRequest?
    var command: MapViewModel.CameraCommand?
    /// Where to open instead of the collection's own framing (the form's Location picker), or nil.
    var startCenter: LatLon?
    /// False for the form's Location picker, so a spot picked in a form is not where the map opens next time.
    var remembersCamera = true
    var leftHanded = false
    /// What capture is drawing (`CaptureSketch`), or the empty collection.
    var sketchJSON = CaptureSketch.empty
    /// The share of the map's height, from the bottom, that a sheet covers; the view area reported is the part left showing.
    var listInset: CGFloat = 0
    /// The part of the map on screen, reported while the list is open.
    var onViewArea: (ViewArea) -> Void = { _ in }
    var onBearingChange: (Double) -> Void = { _ in }
    /// Zoom and heading each time the camera comes to rest.
    var onCameraChange: (Double, Double) -> Void = { _, _ in }
    /// A tap on a feature: the layer's id (`MapLayerSpec.id`) and the feature's global id.
    var onFeaturesTap: ([TapHit]) -> Void = { _ in }
    /// What a utility network trace draws over the map.
    var trace = TraceOverlay.empty
    /// Set while a trace is on: a tap then picks the spot to trace instead of opening a feature.
    var onTraceTap: ((NetworkTap) -> Void)?
    /// True while a cross is up for placing: a tap then brings that spot under it instead of opening what is under the finger.
    var tapToPlace = false
    let onCenterChange: (LatLon) -> Void
    /// Filled in with the map view and the layers that are on, so placing can ask what is under the pin.
    var snapProbe: SnapProbe?

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    func makeUIView(context: Context) -> MLNMapView {
        let view = MLNMapView(frame: .zero)
        view.delegate = context.coordinator
        snapProbe?.view = view
        view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.automaticallyAdjustsContentInset = false
        Self.placeOrnaments(on: view, atLeft: !leftHanded)
        context.coordinator.apply(choice: choice, to: view)
        let tap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.tapped(_:)))
        // Ours waits only for MapLibre's double tap (zoom). Its single tap always succeeds, so waiting on it would starve
        // ours; the two may recognise together.
        tap.delegate = context.coordinator
        for other in view.gestureRecognizers ?? [] {
            if let t = other as? UITapGestureRecognizer, t.numberOfTapsRequired >= 2 { tap.require(toFail: t) }
        }
        view.addGestureRecognizer(tap)
        return view
    }

    /// The logo and the attribution button sit in the corner opposite the thumb stack and the Add button (as on Android),
    /// the attribution button beside the logo, so neither is ever under a control.
    static func placeOrnaments(on view: MLNMapView, atLeft: Bool) {
        view.logoViewPosition = atLeft ? .bottomLeft : .bottomRight
        view.attributionButtonPosition = atLeft ? .bottomLeft : .bottomRight
        view.attributionButtonMargins = CGPoint(x: 96, y: 8)
    }

    func updateUIView(_ view: MLNMapView, context: Context) {
        Self.placeOrnaments(on: view, atLeft: !leftHanded)
        let c = context.coordinator
        c.parent = self
        c.countUpdate()
        if let probe = snapProbe {
            probe.view = view
            var ids = Set<String>()
            for spec in content.layers where visible.contains(spec.id) {
                ids.formUnion(spec.styleLayerIds)
                if content.onlineOnly { ids.formUnion(MapLayerInstaller.pendingSpec(spec).styleLayerIds) }
            }
            probe.layerIds = ids
        }
        if c.appliedChoiceKey != choice.key { c.apply(choice: choice, to: view) }
        c.applyVisibility(on: view)
        if c.reportedInset != listInset {
            c.reportedInset = listInset
            if listInset > 0 { DispatchQueue.main.async { [weak view] in if let view { c.reportArea(view) } } }
        }
        if c.drawnData != content.geoJson, let style = view.style { c.refreshData(on: style) }
        if c.drawnTrace != trace, let style = view.style {
            c.drawnTrace = trace
            TraceLayers.update(on: style, overlay: trace)
        }
        if c.drawnSketch != sketchJSON, let style = view.style {
            c.drawnSketch = sketchJSON
            c.sketchSetAt = Date()
            c.shapeSets += 1
            MapOpenLog.debugNote("sketch: updateUIView saw a new sketch (\(sketchJSON.count) chars), setting the source shape")
            CaptureSketchLayers.update(on: style, json: sketchJSON)
            MapOpenLog.debugNote("sketch: source shape set")
            c.auditSketch(view, json: sketchJSON)
        }
        if let command, command.id != c.handledCommandId {
            c.handledCommandId = command.id
            switch command.kind {
            case .center(let p):
                view.setCenter(CLLocationCoordinate2D(latitude: p.lat, longitude: p.lon), zoomLevel: max(view.zoomLevel, 16), animated: true)
            case .centerAboveSheet(let p):
                // Padding as tall as the sheet's half-height detent: the camera's centre is then the middle of what shows.
                let zoom = max(view.zoomLevel, 16)
                let target = CLLocationCoordinate2D(latitude: p.lat, longitude: p.lon)
                let altitude = MLNAltitudeForZoomLevel(zoom, view.camera.pitch, target.latitude, view.bounds.size)
                let camera = MLNMapCamera(lookingAtCenter: target, altitude: altitude, pitch: view.camera.pitch, heading: view.camera.heading)
                view.setCamera(camera, withDuration: 0.3, animationTimingFunction: nil,
                               edgePadding: UIEdgeInsets(top: 0, left: 0, bottom: view.bounds.height / 2, right: 0), completionHandler: nil)
            case .restore(let p, let zoom, let heading):
                view.setCenter(CLLocationCoordinate2D(latitude: p.lat, longitude: p.lon), zoomLevel: zoom, direction: heading, animated: true)
            case .resetNorth:
                view.resetNorth()
            case .zoomIn:
                view.setZoomLevel(view.zoomLevel + 1, animated: true)
            case .zoomOut:
                view.setZoomLevel(view.zoomLevel - 1, animated: true)
            }
        }
        if let request = zoomRequest, request.id != c.handledZoomId, request.bounds.count == 4 {
            c.handledZoomId = request.id
            let b = request.bounds
            let box = MLNCoordinateBounds(sw: CLLocationCoordinate2D(latitude: b[1], longitude: b[0]),
                                          ne: CLLocationCoordinate2D(latitude: b[3], longitude: b[2]))
            let bottom: CGFloat = request.aboveSheet ? view.bounds.height * 0.5 + 40 : 40
            view.setVisibleCoordinateBounds(box, edgePadding: UIEdgeInsets(top: 60, left: 40, bottom: bottom, right: 40), animated: true)
        }
    }

    final class Coordinator: NSObject, MLNMapViewDelegate, UIGestureRecognizerDelegate {
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

        var parent: MapLibreView
        var appliedChoiceKey: String?
        var handledZoomId: UUID?
        var handledCommandId: UUID?
        private var lastBearing = 0.0
        var reportedInset: CGFloat = 0
        var drawnSketch = CaptureSketch.empty
        /// When the sketch source last got a new shape, so the next drawn frames can be logged (see `mapViewDidFinishRenderingFrame`).
        var sketchSetAt: Date?
        private var framesLogged = 0
        // How often the screen updated the map and set the sketch's shape, a line a second at most and only when it is busy
        // (a map that is told to update many times a second is a suspect for a vertex that draws late). Counts and times only.
        var shapeSets = 0
        private var updateCalls = 0
        private var countSince = Date()

        /// Debug builds only: 0.3, 1.5 and 4 s after a shape is set, what the map says it draws. Compares the dots in the new
        /// shape (how many, where the last one falls on the screen) with what the map reports as rendered, so a vertex that is
        /// set but not painted shows up in the log. Coordinates are fixture or the person's own, so this never ships.
        func auditSketch(_ view: MLNMapView, json: String) {
            #if DEBUG
            guard let data = json.data(using: .utf8), let root = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let features = root["features"] as? [[String: Any]] else { return }
            var points: [CLLocationCoordinate2D] = []
            var rings = 0
            for f in features {
                guard let g = f["geometry"] as? [String: Any], let type = g["type"] as? String else { continue }
                if type == "Point", let c = g["coordinates"] as? [Double], c.count >= 2 { points.append(CLLocationCoordinate2D(latitude: c[1], longitude: c[0])) }
                if type == "Polygon", let r = g["coordinates"] as? [[[Double]]], let first = r.first { rings = first.count }
            }
            guard let last = points.last else { return }
            for delay in [0.3, 1.5, 4.0] {
                DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak view] in
                    guard let view else { return }
                    let at = view.convert(last, toPointTo: view)
                    let inView = view.bounds.contains(at)
                    let all = view.visibleFeatures(in: view.bounds, styleLayerIdentifiers: [CaptureSketchLayers.dotsLayerId]).count
                    let box = CGRect(x: at.x - 12, y: at.y - 12, width: 24, height: 24)
                    let here = view.visibleFeatures(in: box, styleLayerIdentifiers: [CaptureSketchLayers.dotsLayerId]).count
                    let expectedInView = points.filter { view.bounds.contains(view.convert($0, toPointTo: view)) }.count
                    MapOpenLog.debugNote("sketch audit +\(Int(delay * 1000)) ms: \(points.count) dots and \(rings) ring positions in the shape, \(expectedInView) of the dots inside the screen, the map reports \(all) dots rendered on screen and \(here) at the last vertex (\(String(format: "%.7f,%.7f", last.latitude, last.longitude)), screen \(Int(at.x)),\(Int(at.y)), inside: \(inView)), centre \(String(format: "%.7f,%.7f", view.centerCoordinate.latitude, view.centerCoordinate.longitude))")
                }
            }
            #endif
        }

        func countUpdate() {
            updateCalls += 1
            let now = Date()
            guard now.timeIntervalSince(countSince) >= 1 else { return }
            if updateCalls > 5 {
                MapOpenLog.debugNote("sketch: in the last \(Int(now.timeIntervalSince(countSince) * 1000)) ms the screen updated the map \(updateCalls) times and set the sketch \(shapeSets) times")
            }
            updateCalls = 0; shapeSets = 0; countSince = now
        }

        func mapViewDidFinishRenderingFrame(_ mapView: MLNMapView, fullyRendered: Bool) {
            guard let set = sketchSetAt else { return }
            if Date().timeIntervalSince(set) > 4 { sketchSetAt = nil; framesLogged = 0; return }
            framesLogged += 1
            if framesLogged <= 6 { MapOpenLog.debugNote("sketch: a frame was drawn \(Int(Date().timeIntervalSince(set) * 1000)) ms after the shape was set (fully rendered: \(fullyRendered))") }
        }
        var drawnTrace = TraceOverlay.empty
        /// The GeoJSON now on the map's sources, to see when the collection's features change.
        var drawnData: [String: String] = [:]
        private var fitted = false

        init(_ parent: MapLibreView) { self.parent = parent }

        func apply(choice: BasemapChoice, to view: MLNMapView) {
            appliedChoiceKey = choice.key
            // Labels need a font server: a style we write gets the portal's, a style URL brings its own.
            let glyphs = parent.content.layers.contains { $0.paint.labels != nil } ? parent.content.glyphsUrl : nil
            switch choice {
            case .offline(let pkg):
                view.styleJSON = BasemapStyles.offline(pkg, glyphs: glyphs)
            case .online(let b):
                if let url = b.styleUrl, let styleUrl = URL(string: url) {
                    view.styleURL = styleUrl
                } else {
                    view.styleJSON = BasemapStyles.onlineRaster(b, glyphs: glyphs)
                }
            case .noBasemapHere:
                view.styleJSON = BasemapStyles.blank(glyphs: glyphs)
            }
        }

        func mapView(_ mapView: MLNMapView, didFinishLoading style: MLNStyle) {
            MapLayerInstaller.install(parent.content, on: style)
            drawnData = parent.content.geoJson
            drawnSketch = parent.sketchJSON
            CaptureSketchLayers.install(on: style, json: parent.sketchJSON)
            drawnTrace = parent.trace
            TraceLayers.install(on: style, overlay: parent.trace)
            applyVisibility(on: mapView)
            frameOnce(mapView)
        }

        /// Open where the person last was in this collection, else on its data. Done once. The style can finish loading
        /// before the view has its size, and a fit to an empty view lands at whole-world zoom, so it waits for a size.
        private func frameOnce(_ view: MLNMapView, attempt: Int = 0) {
            guard !fitted else { return }
            if view.bounds.width < 50 || view.bounds.height < 50 {
                if attempt < 40 {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self, weak view] in
                        if let self, let view { self.frameOnce(view, attempt: attempt + 1) }
                    }
                } else {
                    fitted = true   // gave up waiting: the person's own panning is what gets remembered from here
                }
                return
            }
            let id = parent.content.collectionId
            if let at = parent.startCenter {
                fitted = true
                view.setCenter(CLLocationCoordinate2D(latitude: at.lat, longitude: at.lon), zoomLevel: 17, animated: false)
                return
            }
            if let saved = CameraMemory.saved(id), saved.zoom >= CameraMemory.minimumUsefulZoom {
                fitted = true
                view.setCenter(CLLocationCoordinate2D(latitude: saved.lat, longitude: saved.lon), zoomLevel: saved.zoom, direction: saved.bearing, animated: false)
                return
            }
            fitted = true   // framed, or nothing to frame (no data extent): either way the person's view is kept from here
            guard let b = parent.content.bounds, b.count == 4 else { return }
            if b[2] - b[0] > 1e-4 || b[3] - b[1] > 1e-4 {
                let box = MLNCoordinateBounds(sw: CLLocationCoordinate2D(latitude: b[1], longitude: b[0]),
                                              ne: CLLocationCoordinate2D(latitude: b[3], longitude: b[2]))
                view.setVisibleCoordinateBounds(box, edgePadding: UIEdgeInsets(top: 60, left: 40, bottom: 40, right: 40), animated: false)
                // A tight box would zoom past what is useful (Android caps the same way).
                if view.zoomLevel > 17 { view.setZoomLevel(17, animated: false) }
            } else {
                view.setCenter(CLLocationCoordinate2D(latitude: b[1], longitude: b[0]), zoomLevel: 14, animated: false)
            }
        }

        /// Swap the features in the existing sources (a record just queued), keeping the layers as they are.
        func refreshData(on style: MLNStyle) {
            drawnData = parent.content.geoJson
            for spec in parent.content.layers {
                let sourceId = parent.content.onlineOnly ? MapLayerInstaller.pendingSpec(spec).sourceId : spec.sourceId
                guard let text = parent.content.geoJson[spec.id], let source = style.source(withIdentifier: sourceId) as? MLNShapeSource,
                      let shape = try? MLNShape(data: Data(text.utf8), encoding: String.Encoding.utf8.rawValue) else { continue }
                source.shape = shape
            }
        }

        /// The features under the finger, topmost layer first; a 22 pt box so a small point is easy to hit.
        @objc func tapped(_ gesture: UITapGestureRecognizer) {
            guard gesture.state == .ended, let view = gesture.view as? MLNMapView else { return }
            let at = gesture.location(in: view)
            // Placing with the cross: the tapped spot comes under it.
            if parent.tapToPlace {
                view.setCenter(view.convert(at, toCoordinateFrom: view), animated: true)
                return
            }
            // A utility network trace is on: the tap picks the spot to trace, not a feature to open.
            if let onTrace = parent.onTraceTap {
                let coordinate = view.convert(at, toCoordinateFrom: view)
                let reach = NetworkTap.reach(metresPerPoint: view.metersPerPoint(atLatitude: coordinate.latitude))
                onTrace(NetworkTap(lat: coordinate.latitude, lon: coordinate.longitude, reachMetres: reach))
                return
            }
            let box = CGRect(x: at.x - 22, y: at.y - 22, width: 44, height: 44)
            // Every feature under the finger, from every visible layer, top layer first, each once (a polygon is a fill and
            // an outline: one feature, one row). A point inside a park polygon gives both, and the person picks.
            var found: [TapHit] = []
            var seen = Set<String>()
            for spec in parent.content.layers where parent.visible.contains(spec.id) {
                var ids = Set(spec.styleLayerIds)
                if parent.content.onlineOnly { ids.formUnion(MapLayerInstaller.pendingSpec(spec).styleLayerIds) }
                for hit in view.visibleFeatures(in: box, styleLayerIdentifiers: ids) {
                    // A tile feature carries its id as `_global_id`; a drawn (cached or queued) one has a feature identifier.
                    var global = (hit.attribute(forKey: "_global_id") as? String) ?? ""
                    if global.isEmpty, let id = hit.identifier { global = "\(id)" }
                    guard !global.isEmpty, seen.insert("\(spec.id)|\(global)").inserted else { continue }
                    let label = ["name", "title", "label"].lazy
                        .compactMap { hit.attribute(forKey: $0) as? String }
                        .first { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
                    found.append(TapHit(layerId: spec.id, globalId: global, layerTitle: spec.title, label: label,
                                        symbol: RecordSymbols.plain(spec), color: spec.paint.swatchColor(spec.kind)))
                }
            }
            if !found.isEmpty { parent.onFeaturesTap(found) }
        }

        func mapView(_ mapView: MLNMapView, regionDidChangeAnimated animated: Bool) {
            let c = mapView.centerCoordinate
            // Remember the place once the first framing is done, so the start-up world view is never what is kept.
            if fitted, parent.remembersCamera, mapView.zoomLevel >= CameraMemory.minimumUsefulZoom {
                CameraMemory.save(parent.content.collectionId,
                                  CameraMemory.View(lat: c.latitude, lon: c.longitude, zoom: mapView.zoomLevel, bearing: mapView.direction))
            }
            parent.onCenterChange(LatLon(lat: c.latitude, lon: c.longitude))
            parent.onCameraChange(mapView.zoomLevel, mapView.direction)
            if parent.listInset > 0 { reportArea(mapView) }
            let bearing = mapView.direction
            if abs(bearing - lastBearing) > 0.5 {
                lastBearing = bearing
                parent.onBearingChange(bearing)
            }
        }

        /// The four corners of the part of the map a sheet leaves showing, as places, for the records-in-view list.
        func reportArea(_ view: MLNMapView) {
            let w = view.bounds.width, h = view.bounds.height
            guard w > 50, h > 50 else { return }
            let bottom = h * (1 - parent.listInset)
            let points = [CGPoint(x: 0, y: 0), CGPoint(x: w, y: 0), CGPoint(x: w, y: bottom), CGPoint(x: 0, y: bottom)]
            let corners = points.map { p -> LatLon in
                let c = view.convert(p, toCoordinateFrom: view)
                return LatLon(lat: c.latitude, lon: c.longitude)
            }
            if let area = ViewArea(corners: corners) { parent.onViewArea(area) }
        }

        func mapViewRegionIsChanging(_ mapView: MLNMapView) {
            let bearing = mapView.direction
            if abs(bearing - lastBearing) > 0.5 {
                lastBearing = bearing
                parent.onBearingChange(bearing)
            }
        }

        func applyVisibility(on view: MLNMapView) {
            guard let style = view.style else { return }
            for spec in parent.content.layers {
                let on = parent.visible.contains(spec.id)
                for id in spec.visibilityLayerIds { style.layer(withIdentifier: id)?.isVisible = on }
                if parent.content.onlineOnly {
                    for id in MapLayerInstaller.pendingSpec(spec).visibilityLayerIds { style.layer(withIdentifier: id)?.isVisible = on }
                }
            }
        }
    }
}

extension UIColor {
    /// `#rrggbb`.
    convenience init(hex: String) {
        let s = hex.hasPrefix("#") ? String(hex.dropFirst()) : hex
        let v = UInt32(s, radix: 16) ?? 0
        self.init(red: CGFloat((v >> 16) & 0xff) / 255, green: CGFloat((v >> 8) & 0xff) / 255, blue: CGFloat(v & 0xff) / 255, alpha: 1)
    }
}

/// The layers of the collection (show or hide each, or move the map to it) and, online with a choice of two
/// or more, the org's basemaps as cards. Mirrors Android's Layers and Basemaps tabs.
struct LayersSheet: View {
    let content: MapContent
    @ObservedObject var model: MapViewModel
    let online: Bool
    let previews: BasemapPreviews
    /// Hands one of the download or manage choices back to the map, which opens it once this sheet has left.
    let onOfflineMaps: (MoreChoice) -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var tab = 0

    /// One basemap is not a choice. Offline the tab still shows, with the ones not saved for this place greyed out.
    private var hasBasemaps: Bool { model.basemapOptions.count >= 2 }

    var body: some View {
        NavigationStack {
            VStack(spacing: 0) {
                if hasBasemaps {
                    Picker("", selection: $tab) {
                        Text("map_layers").tag(0)
                        Text("map_basemaps").tag(1)
                    }
                    .pickerStyle(.segmented)
                    .padding(.horizontal, Spacing.gutter)
                    .padding(.vertical, Spacing.s8)
                }
                if hasBasemaps && tab == 1 {
                    BasemapGrid(content: content, model: model, online: online, previews: previews)
                } else {
                    layerList
                }
                if !hasBasemaps || tab == 1 { offlineMapButtons }
            }
            .navigationTitle(hasBasemaps ? Text(verbatim: "") : Text("map_layers"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .confirmationAction) { Button("offline_dismiss") { dismiss() }.accessibilityIdentifier("layers.close") }
            }
            .background(Contour.surface1)
        }
        .solidSheetBackground()
    }

    /// Saving maps for use without a signal starts here too: the area on screen, or the list of saved areas.
    private var offlineMapButtons: some View {
        VStack(spacing: Spacing.s8) {
            Button { onOfflineMaps(.downloadArea) } label: {
                Label { Text("more_download_area") } icon: { FieldIcon(FieldIcons.cloudDownload, size: 20) }
                    .frame(maxWidth: .infinity, minHeight: Spacing.touchTarget)
            }
            .buttonStyle(.borderedProminent)
            .accessibilityIdentifier("layers.download_area")
            Button { onOfflineMaps(.offlineAreas) } label: {
                Label { Text("collection_offline_areas") } icon: { FieldIcon(FieldIcons.map, size: 20) }
                    .frame(maxWidth: .infinity, minHeight: Spacing.touchTarget)
            }
            .buttonStyle(.bordered)
            .accessibilityIdentifier("layers.offline_areas")
        }
        .padding(Spacing.gutter)
    }

    private var layerList: some View {
        List {
            ForEach(content.layers, id: \.id) { spec in
                let legend = LayerLegend.of(spec.paint, otherLabel: String(localized: "map_legend_other"))
                VStack(alignment: .leading, spacing: Spacing.s4) {
                    HStack(spacing: Spacing.s12) {
                        LayerLeadMark(spec: spec, legend: legend)
                            .accessibilityHidden(true)
                        Toggle(isOn: Binding(get: { model.visible.contains(spec.id) }, set: { model.setVisible(spec.id, $0) })) {
                            Text(verbatim: spec.title).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                        }
                        // An identifier for the UI tests. VoiceOver is unaffected: it still reads the layer's name and its on or off value.
                        .accessibilityIdentifier("layers.switch.\(spec.title)")
                        Button {
                            model.zoom(to: spec, content: content)
                            dismiss()
                        } label: {
                            Image(systemName: "scope")
                        }
                        .buttonStyle(.borderless)
                        .accessibilityLabel(Text(verbatim: String(format: String(localized: "map_layer_zoom_to"), spec.title)))
                    }
                    // The classes of a layer drawn by unique values, breaks or time bins, under its name.
                    LayerLegendRows(spec: spec, legend: legend, shown: model.visible.contains(spec.id))
                        .padding(.leading, 14 + Spacing.s12)
                }
                .listRowBackground(Contour.surface1)
            }
        }
        .contourList()
    }
}

/// The basemaps as cards, two to a row: a picture of each (when it has one), its name, the current one ringed
/// and ticked. Radio rows: picking the map's own clears the pick.
private struct BasemapGrid: View {
    let content: MapContent
    @ObservedObject var model: MapViewModel
    let online: Bool
    let previews: BasemapPreviews

    var body: some View {
        let current = model.shownBasemapId(online: online, content: content)
        let available = model.availableOffline(online: online, content: content)
        ScrollView {
            LazyVGrid(columns: [GridItem(.flexible(), spacing: Spacing.s12), GridItem(.flexible(), spacing: Spacing.s12)], spacing: Spacing.s12) {
                ForEach(model.basemapOptions, id: \.id) { option in
                    BasemapCard(option: option, selected: option.id == current, enabled: available.map { $0.contains(option.id) } ?? true,
                                center: model.center, previews: previews) {
                        model.pickBasemap(option.id, ownId: content.onlineBasemapId)
                    }
                }
            }
            .padding(Spacing.gutter)
        }
    }
}

private struct BasemapCard: View {
    let option: BasemapOption
    let selected: Bool
    let enabled: Bool
    let center: LatLon?
    let previews: BasemapPreviews
    let onTap: () -> Void
    @State private var picture: UIImage?

    var body: some View {
        Button(action: onTap) {
            VStack(alignment: .leading, spacing: Spacing.s8) {
                ZStack {
                    Rectangle().fill(Contour.surface2)
                    if let picture {
                        Image(uiImage: picture).resizable().scaledToFill()
                    }
                }
                .aspectRatio(320.0 / 176.0, contentMode: .fit)
                .clipShape(RoundedRectangle(cornerRadius: Radius.lg))
                HStack {
                    Text(verbatim: option.label).font(FieldFont.secondary).foregroundStyle(Contour.ink).lineLimit(2)
                    Spacer(minLength: 0)
                    if selected {
                        Image(systemName: "checkmark.circle.fill").foregroundStyle(Contour.info).accessibilityHidden(true)
                    }
                }
                if !enabled {
                    Text("map_basemap_not_offline").font(FieldFont.caption).foregroundStyle(Contour.muted)
                }
            }
            .padding(Spacing.s8)
            .overlay(RoundedRectangle(cornerRadius: Radius.lg).stroke(selected ? Contour.info : Contour.muted.opacity(0.3), lineWidth: selected ? 2 : 1))
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .opacity(enabled ? 1 : 0.4)
        .accessibilityLabel(Text(verbatim: option.label))
        .accessibilityAddTraits(selected ? [.isSelected, .isButton] : .isButton)
        // No place yet means no picture: one made over the open ocean would be kept as that basemap's card.
        .task(id: PreviewKey(id: option.id, lat: center?.lat, lon: center?.lon)) {
            guard let center else { return }
            picture = await previews.load(option.basemap, lat: center.lat, lon: center.lon)
        }
    }

    private struct PreviewKey: Equatable {
        let id: String
        let lat: Double?
        let lon: Double?
    }
}

/// The unfinished features on a collection: tap one to carry on, swipe or press Discard to throw it away.
/// Holds the pick made in a sheet until that sheet has gone, so a full-screen cover is never presented over one that is
/// still leaving (which drew the form see-through over the map).
struct SheetThenCover: Equatable {
    private(set) var pending: String?
    mutating func request(_ id: String) { pending = id }
    /// Call from the sheet's onDismiss: the pick to open now, once.
    mutating func sheetDismissed() -> String? { defer { pending = nil }; return pending }
}

enum MoreChoice { case recent, outbox, scan, downloadArea, collectionPage, offlineAreas, trace, location, voicePoints }

/// The More menu as a sheet of 56 pt rows (Android `MapMoreSheet`): what the phone saved today, and the Outbox.
struct MapMoreSheet: View {
    /// The owner linked a utility network to this collection.
    var showTrace = false
    /// Hands-free voice points can be started here: the phone can listen, and the collection takes points.
    var showVoicePoints = false
    let choose: (MoreChoice) -> Void

    var body: some View {
        VStack(spacing: 0) {
            row("more_download_area", FieldIcons.cloudDownload, .downloadArea)
            row("more_recent", FieldIcons.listChecks, .recent)
            HStack(spacing: Spacing.s16) {
                Image(systemName: "barcode.viewfinder").font(.system(size: 22)).foregroundStyle(Contour.accent).frame(width: 24)
                Text("more_scan").font(FieldFont.body).foregroundStyle(Contour.ink)
                Spacer()
            }
            .padding(.horizontal, Spacing.gutter).frame(minHeight: 56).contentShape(Rectangle())
            .onTapGesture { choose(.scan) }
            .accessibilityAddTraits(.isButton)
            .accessibilityIdentifier("more.scan")
            row("screen_outbox", FieldIcons.cloudUpload, .outbox)
            row("collection_offline_areas", FieldIcons.map, .offlineAreas)
            row("more_collection_page", FieldIcons.clipboardList, .collectionPage)
            if showTrace { row("more_trace", FieldIcons.layers, .trace) }
            row("more_location", FieldIcons.satellite, .location).accessibilityIdentifier("more.location")
            if showVoicePoints { row("more_voice_points", FieldIcons.mic, .voicePoints, id: "more.voice_points") }
            Spacer(minLength: 0)
        }
        .padding(.top, Spacing.s8)
        .background(Contour.surface1.ignoresSafeArea())
    }

    /// An id is only set where one is given: an empty one would hide the row's label from the UI tests.
    @ViewBuilder
    private func row(_ title: LocalizedStringKey, _ icon: String, _ choice: MoreChoice, id: String? = nil) -> some View {
        if let id { rowButton(title, icon, choice).accessibilityIdentifier(id) } else { rowButton(title, icon, choice) }
    }

    private func rowButton(_ title: LocalizedStringKey, _ icon: String, _ choice: MoreChoice) -> some View {
        Button { choose(choice) } label: {
            HStack(spacing: Spacing.s16) {
                FieldIcon(icon).foregroundStyle(Contour.accent)
                Text(title).font(FieldFont.body).foregroundStyle(Contour.ink)
                Spacer()
            }
            .padding(.horizontal, Spacing.gutter).frame(minHeight: 56).contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

/// A feature being walked to.
struct NavigateSession: Equatable {
    let title: String
    let geometry: JSONValue?
}

/// A shape being moved: its model and the feature it belongs to.
struct MoveSession {
    let model: MoveModel
    let layerId: String
    let globalId: String
}

/// One id for every record, so the sheet stays up while its content changes (a related record, or Back).
struct DetailsItem: Identifiable { let details: FeatureDetails; var id: String { "details" } }

/// What the map's details sheet is showing: the wait for a record, the record, or the note that it cannot be read.
enum DetailsPhase: Identifiable, Equatable {
    case loading, missing
    /// The portal could not be asked about this feature (layer id, feature id), so the tap can be tried again.
    case unreachable(String, String)
    case found(FeatureDetails)
    /// One id for every phase, so the sheet stays up and its content changes in place.
    var id: String { "details" }
}

struct DraftsSheet: View {
    let drafts: [DraftSummary]
    let open: (DraftSummary) -> Void
    let discard: (String) -> Void

    var body: some View {
        NavigationStack {
            List(drafts) { d in
                HStack {
                    Button { open(d) } label: {
                        HStack(spacing: Spacing.s12) {
                            SymbolSwatch(symbol: d.symbol)
                            VStack(alignment: .leading, spacing: Spacing.s4) {
                                let layerName = d.layerLabel ?? String(localized: "collection_draft_unknown_layer")
                                // The class value heads a classified layer's draft; the name from its answers and the layer sit under it.
                                let headline = d.symbol?.classValue ?? d.title ?? layerName
                                let titleLine: String? = d.title.flatMap { $0 != headline ? $0 : nil }
                                let layerLine: String? = layerName != headline ? layerName : nil
                                let sub = [titleLine, layerLine, DraftSummary.when(d.updatedAt)].compactMap { $0 }.joined(separator: " · ")
                                Text(verbatim: headline).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                                Text(verbatim: sub).font(FieldFont.secondary).foregroundStyle(Contour.muted)
                            }
                        }
                    }
                    .buttonStyle(.plain)
                    Spacer()
                    Button(String(localized: "collection_draft_discard"), role: .destructive) { discard(d.id) }
                        .buttonStyle(.borderless)
                }
                .listRowBackground(Contour.surface1)
            }
            .scrollContentBackground(.hidden)
            .background(Contour.surface0)
            .navigationTitle(Text("collection_drafts_title"))
            .navigationBarTitleDisplayMode(.inline)
        }
        .solidSheetBackground()
    }
}

extension DraftSummary {
    static func date(_ stamp: String) -> Date? {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f.date(from: stamp) ?? ISO8601DateFormatter().date(from: stamp)
    }

    static func when(_ stamp: String) -> String {
        guard let date = date(stamp) else { return stamp }
        return date.formatted(date: .abbreviated, time: .shortened)
    }
}

/// What Locate says when it cannot centre the map.

/// The compass, in its own view so only it redraws as the map turns.
private struct CompassControl: View {
    @ObservedObject var compass: CompassModel
    let action: () -> Void

    var body: some View {
        MapControl(icon: FieldIcons.compass, label: "map_compass", action: action)
            .rotationEffect(.degrees(-compass.bearing))
    }
}

/// The map's heading in degrees.
final class CompassModel: ObservableObject {
    @Published var bearing: Double = 0
}

/// How tall the placing bar is while a feature is being placed (0 otherwise), so the thumb stack can sit above it.
/// The height of the trace panel across the bottom of the map, zero while there is none.
struct TraceHeightKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

struct PlacingBarHeightKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}


extension View {
    /// An opaque sheet in the app's own surface colour. The system's translucent sheet lets the map show through, which
    /// leaves grey secondary text hard to read; on iOS before 16.4 the sheet is already opaque.
    @ViewBuilder
    func solidSheetBackground() -> some View {
        if #available(iOS 16.4, *) { presentationBackground(Contour.surface1) } else { self }
    }

    /// A list that sits on the app's own surface, not the system grouped grey, with each row on a card colour.
    func contourList() -> some View {
        scrollContentBackground(.hidden).background(Contour.surface1)
    }
}

private extension View {
    /// A drag on the list scrolls the list instead of lifting the sheet to full height, so half the map stays in view
    /// with every record reachable; the sheet's handle still resizes it (Android's half-height sheet works the same
    /// way). iOS 16.4 and later.
    @ViewBuilder
    func listScrollsAtHalfHeight() -> some View {
        if #available(iOS 16.4, *) { presentationContentInteraction(.scrolls) } else { self }
    }

    /// Lets the map behind a short sheet keep taking touches, where the system allows it (iOS 16.4 and later).
    @ViewBuilder
    func mapStaysTouchable(upThrough detent: PresentationDetent) -> some View {
        if #available(iOS 16.4, *) { presentationBackgroundInteraction(.enabled(upThrough: detent)) } else { self }
    }
}


/// Several features under one tap (Android `UnderTapSheet`): a title, then a row for each, drawn like the rows of the
/// records-in-view list. A tap picks a row, which then offers Zoom, Details and Navigate; Zoom keeps the sheet up and
/// offers Back to the previous view.
struct TapChoiceSheet: View {
    let hits: [TapHit]
    var canGoBack = false
    /// A row came into view: name it (cancelled when it leaves).
    var onNeed: (TapHit) async -> Void = { _ in }
    var onZoom: (TapHit) -> Void = { _ in }
    var onBack: () -> Void = {}
    let onDetails: (TapHit) -> Void
    var onNavigate: (TapHit) -> Void = { _ in }
    let onClose: () -> Void
    @State private var picked: String?

    var body: some View {
        VStack(spacing: 0) {
            Text("map_under_tap").font(FieldFont.title).foregroundStyle(Contour.ink)
                .padding(.horizontal, Spacing.gutter).padding(.vertical, Spacing.s8)
                .frame(maxWidth: .infinity, alignment: .leading)
            if canGoBack {
                Button(action: onBack) {
                    HStack(spacing: Spacing.s8) {
                        FieldIcon(FieldIcons.arrowLeft, size: 20)
                        Text("inview_back").font(FieldFont.label).lineLimit(1)
                    }
                    .foregroundStyle(Contour.accent)
                    .padding(.horizontal, Spacing.gutter)
                    .frame(minHeight: Spacing.touchTarget, alignment: .leading)
                }
                .buttonStyle(.plain)
                .accessibilityIdentifier("map.under_tap.back")
            }
            ScrollView {
                LazyVStack(spacing: 0) {
                    ForEach(Array(hits.enumerated()), id: \.element.id) { i, hit in
                        row(hit, index: i)
                        Rectangle().fill(Contour.border).frame(height: 1).padding(.leading, Spacing.gutter)
                    }
                }
            }
            .accessibilityIdentifier("map.under_tap")
        }
        .padding(.top, Spacing.s8)
        .background(Contour.surface1.ignoresSafeArea())
    }

    private func row(_ hit: TapHit, index i: Int) -> some View {
        let isPicked = picked == hit.id
        // Zoom and Navigate need its shape, which comes with its record; Details always works.
        var actions = [RecordRowAction]()
        if hit.geometry != nil { actions.append(RecordRowAction(key: "inview_zoom", id: "map.under_tap.zoom") { onZoom(hit) }) }
        actions.append(RecordRowAction(key: "inview_details", id: "map.under_tap.details") { onDetails(hit) })
        if hit.geometry != nil { actions.append(RecordRowAction(key: "details_navigate", id: "map.under_tap.navigate") { onNavigate(hit) }) }
        return RecordRow(symbol: hit.symbol ?? RecordSymbol(kind: .point, color: hit.color, strokeColor: "#ffffff", fillOpacity: 1, classValue: nil),
                         title: hit.label ?? hit.layerTitle, extras: hit.extras,
                         layerName: hit.label != nil ? hit.layerTitle : nil,
                         picked: isPicked, rowId: "map.under_tap.\(i)",
                         onPick: { picked = isPicked ? nil : hit.id }, actions: actions)
            .task(id: hit.id) { await onNeed(hit) }
    }
}

/// Counts the changes of the models the map's sketch depends on: capture (its vertices, phase and layers) and the move of a
/// shape (its vertices and picked vertex). A view that holds such a model as plain state is not updated by them; one that
/// holds this and reads `changes` is, once per change.
final class CaptureSketchWatch: ObservableObject {
    @Published private(set) var changes = 0
    private var captureSubscription: AnyCancellable?
    private var moveSubscription: AnyCancellable?

    @MainActor
    func follow(_ model: CaptureModel) {
        captureSubscription = Publishers.Merge4(model.$vertices.map { _ in () }, model.$phase.map { _ in () },
                                                model.$template.map { _ in () }, model.$templates.map { _ in () })
            .sink { [weak self] _ in self?.bump("capture") }
    }

    @MainActor
    func follow(_ model: MoveModel) {
        moveSubscription = model.$edit.map { _ in () }.sink { [weak self] _ in self?.bump("move") }
    }

    private func bump(_ what: String) {
        // `@Published` sends before the value is stored; the next turn of the run loop sees the new one.
        DispatchQueue.main.async { [weak self] in
            self?.changes &+= 1
            MapOpenLog.debugNote("sketch: the \(what) model changed, the map is told")
        }
    }
}
