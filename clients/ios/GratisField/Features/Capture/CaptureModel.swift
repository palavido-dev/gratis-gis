// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import Foundation

/// What the capture flow hands to the form flow: where, and on which layer.
struct PlacedFeature: Equatable {
    var template: CaptureTemplate
    /// GeoJSON geometry, validated by the engine.
    var geometry: JSONValue
    /// The device fix to stamp into the layer's GPS columns, when one was fresh. The engine decides whether it applies.
    var fix: GpsFix?
    /// The new feature's id: the form's draft id.
    var id: String = UUID().uuidString.lowercased()
}

enum CapturePhase: Equatable { case idle, pickTemplate, placing }

/// The running average of a point being placed at the GPS fix.
struct Averaging: Equatable {
    var counted: Int
    var target: Int
    var accuracyM: Double?
    var rejected = 0
}

/// Streaming capture of a line or polygon: vertices drop as you walk. Paused keeps the line and still takes
/// hand-placed vertices.
enum StreamMode: Equatable { case off, running, paused }

/// Why the last tap did nothing.
enum CaptureNotice: Equatable { case noFix, noCenter }

/// The point's GPS fix is looser than the requirement (or there is none): ask before capturing it.
struct AccuracyWarning: Equatable {
    var fix: GpsFix
    var requiredM: Double
}

/// The placing flow: pick a layer, put a point, or the vertices of a line or polygon, at the crosshair or at the
/// GPS fix, then hand the geometry on. Whether the geometry may be saved is the engine's call
/// (`geometry.validate`); this class only collects vertices and asks. It knows nothing of the map: the screen
/// passes the crosshair position in and draws `vertices` itself. Mirrors Android's `CaptureViewModel`; resuming a
/// killed shape and drafts arrive in a later slice.
@MainActor
final class CaptureModel: ObservableObject {
    /// A fix older than this while GPS is on means the signal is lost (Android's `STALE_AFTER_MS`).
    static let staleAfterMs: Int64 = 10_000
    /// Under trees a phone gives 6 to 15 m: with no requirement set, an average keeps fixes up to this.
    static let averageFallbackRejectM = 10.0

    @Published private(set) var phase: CapturePhase = .idle {
        didSet { if phase != oldValue { syncCheckpoint() } }
    }
    @Published private(set) var templates: [CaptureTemplate] = []
    @Published private(set) var template: CaptureTemplate?
    @Published private(set) var vertices: [LatLon] = [] {
        didSet { if vertices != oldValue { syncCheckpoint() } }
    }
    /// Whether "My location" on a point averages fixes first.
    @Published var averageEnabled = false
    @Published private(set) var averaging: Averaging?
    @Published private(set) var problems: [GeometryProblem] = []
    @Published private(set) var notice: CaptureNotice?
    @Published private(set) var busy = false
    /// Set while a point placed at a too-loose fix waits for "Wait for a better fix" or "Capture anyway".
    @Published private(set) var accuracyWarning: AccuracyWarning?

    /// A point placed at the GPS fix waits here for Save or a nudge, when the collection asks to confirm it.
    @Published private(set) var confirming = false
    /// The collection owner's "confirm location after capture".
    var confirmLocation = false
    /// The fix the point being confirmed was placed at, until it is nudged by hand.
    private var confirmFix: GpsFix?

    /// Parallel to `vertices`: the monotonic time a vertex was streamed at, nil when it was placed by hand.
    @Published private(set) var vertexAt: [Int64?] = []
    @Published private(set) var stream: StreamMode = .off
    /// Fixes skipped for being looser than the accuracy limit, since streaming started.
    @Published private(set) var streamSkipped = 0
    /// False when the keep-alive could not start: streaming will stop when the screen locks.
    @Published private(set) var streamKeptAlive = true
    @Published private(set) var streamPolicy = StreamPolicy()

    /// "Undo last seconds" removes streamed vertices from this long before the newest.
    static let undoWindowMs: Int64 = 10_000
    /// Streamed runs thin to this tolerance on finish.
    static let thinToleranceM = 0.5

    /// Fixes worse than this are left out of an average: the collection's requirement, else the fallback.
    private(set) var rejectLimitM = CaptureModel.averageFallbackRejectM

    private let source: FixSource
    private let rules: GpsRuling
    private let geometry: GeometryChecking
    private let onPlaced: (PlacedFeature) -> Void
    private var averageResult: GpsFix?
    private var averageSub: AnyCancellable?
    private var streamSub: AnyCancellable?
    private var recorder = StreamRecorder(StreamPolicy())
    private var lastStreamedFix: Int64?
    private let keepAlive: StreamKeepAlive?
    private var requirement = (collectionM: Double?.none, userM: Double?.none)

    init(source: FixSource, rules: GpsRuling, geometry: GeometryChecking, keepAlive: StreamKeepAlive? = nil,
         checkpoints: PlacementCheckpoints = NoPlacementCheckpoints(), onPlaced: @escaping (PlacedFeature) -> Void) {
        self.checkpoints = checkpoints
        self.source = source
        self.keepAlive = keepAlive
        self.rules = rules
        self.geometry = geometry
        self.onPlaced = onPlaced
    }

    // MARK: Picking up an unfinished shape (Android `CaptureViewModel.resumable`)

    private let checkpoints: PlacementCheckpoints
    /// The collection on screen, which a new shape is saved under.
    private(set) var collectionId: String?
    private var collectionName: String?
    /// An unfinished line or polygon an earlier run left behind: offered once, then resumed or discarded.
    @Published private(set) var resumable: PlacementCheckpoint?
    /// The collection the screen should switch to so a saved shape can carry on, set when Resume is tapped while another
    /// collection is shown.
    @Published private(set) var openCollection: String?
    /// The saved shape's collection is open but its layer does not take new features (now): the person decides.
    @Published private(set) var layerGone = false
    private var checkpointTask: Task<Void, Never>?

    func setCollection(id: String?, name: String?) {
        collectionId = id
        collectionName = name
    }

    /// Looks for a shape left behind. Call once the collection and the signed-in account are known.
    func loadResumable() async {
        guard phase == .idle else { return }
        resumable = await checkpoints.load()
    }

    /// Carry on with the saved shape: back in placing, every vertex kept, streaming paused.
    func resume() {
        guard let cp = resumable else { return }
        if let t = templates.first(where: { $0.id == cp.templateId }) {
            begin(cp, t)
            return
        }
        // Another collection is on screen: open the shape's own, and carry on when its layers are in.
        guard let wanted = cp.collectionId else { return }
        if wanted == collectionId {
            // Already there, and its layer is not among those that take a feature.
            layerGone = true
            return
        }
        openCollection = wanted
    }

    /// Throw the saved shape away.
    func discardResumable() {
        resumable = nil
        openCollection = nil
        layerGone = false
        syncCheckpoint()
    }

    private func begin(_ cp: PlacementCheckpoint, _ t: CaptureTemplate) {
        // `resumable` stays set until the shape is whole, so the half-set state in between never rewrites the saved file.
        openCollection = nil
        layerGone = false
        stopAveraging()
        stopStream()
        template = t
        vertices = cp.vertices
        // Treated as hand placed: a resumed shape is never thinned.
        vertexAt = cp.vertices.map { _ in nil }
        stream = cp.streamed ? .paused : .off
        streamSkipped = 0
        averaging = nil
        problems = []
        notice = nil
        accuracyWarning = nil
        phase = .placing
        resumable = nil
        syncCheckpoint()
    }

    /// Makes the saved shape match the state now: the vertices of a line or polygon being placed, or nothing. While an
    /// offer is open the saved shape is not touched at all.
    private func syncCheckpoint() {
        guard resumable == nil else { return }
        let keep: PlacementCheckpoint?
        if phase == .placing, let t = template, t.kind != .point, !vertices.isEmpty {
            keep = PlacementCheckpoint(templateId: t.id, vertices: vertices, streamed: stream != .off,
                                       collectionId: collectionId, collectionName: collectionName)
        } else {
            keep = nil
        }
        // One write after another, so a late one cannot bring back a shape that was finished.
        let previous = checkpointTask
        let store = checkpoints
        checkpointTask = Task {
            await previous?.value
            await store.save(keep)
        }
    }

    /// The layers that can be added to on the collection on screen.
    func setTemplates(_ list: [CaptureTemplate]) {
        if let current = template, !list.contains(where: { $0.layerId == current.layerId }) {
            // The collection changed under a half-placed feature: start over.
            reset()
            onCancelled?()
        }
        templates = list
        // The collection a Resume asked for has arrived.
        if let cp = resumable {
            if layerGone, collectionId == cp.collectionId, list.contains(where: { $0.id == cp.templateId }) { layerGone = false }
            if let wanted = openCollection, collectionId == wanted {
                if let t = list.first(where: { $0.id == cp.templateId }) {
                    begin(cp, t)
                } else if !list.isEmpty {
                    // Its layer is not in this list: nothing is deleted, the offer stays and says so.
                    openCollection = nil
                    layerGone = true
                }
            }
        }
    }

    /// The collection's required accuracy and the person's own stricter one for this device. The shared engine
    /// picks the stricter and never the looser, and that decides both the point warning and the average's limit.
    func setRequirement(collectionM: Double?, userM: Double?) async {
        requirement = (collectionM, userM)
        let resolved = try? await rules.judge(accuracyM: nil, collectionM: collectionM, userM: userM).requiredM
        rejectLimitM = resolved ?? Self.averageFallbackRejectM
        streamPolicy.maxAccuracyM = resolved ?? StreamPolicy.fallbackMaxAccuracyM
        recorder.policy = streamPolicy
    }

    /// How often streaming drops a vertex. Applies to the next fix, even while streaming.
    func setStreamSpacing(distanceM: Double?, intervalMs: Int64?) {
        streamPolicy.distanceM = distanceM
        streamPolicy.intervalMs = intervalMs
        recorder.policy = streamPolicy
    }

    /// The add button: straight to placing with one template, otherwise the picker.
    func start() {
        switch templates.count {
        case 0: break
        case 1: choose(templates[0])
        default: phase = .pickTemplate
        }
    }

    func choose(_ t: CaptureTemplate) {
        stopAveraging()
        stopStream()
        stream = .off
        template = t
        vertices = []
        vertexAt = []
        averaging = nil
        problems = []
        notice = nil
        accuracyWarning = nil
        phase = .placing
    }

    /// Called when the person cancels placing (not when a feature is placed), so a scanned code waiting for it is let go.
    var onCancelled: (() -> Void)?

    func cancel() {
        reset()
        onCancelled?()
    }

    /// Drop the last vertex (or stop an average in progress).
    func undo() {
        if averaging != nil {
            stopAveraging()
            return
        }
        guard !vertices.isEmpty else { return }
        vertices.removeLast()
        if !vertexAt.isEmpty { vertexAt.removeLast() }
        problems = []
        notice = nil
    }

    /// The crosshair commit. A point is placed and finished; a line or polygon gets a vertex.
    func placeAtCrosshair(_ center: LatLon?) {
        guard let t = template, !confirming else { return }
        guard let center else {
            notice = .noCenter
            return
        }
        addVertex(center)
        // Placed by hand: the live fix is not this point's position, so it is never judged or flagged.
        if t.kind == .point { complete(fix: nil, skipAccuracyGate: false) }
    }

    /// The GPS commit. With averaging on, a point first collects fixes.
    func placeAtFix() {
        guard let t = template, !confirming else { return }
        guard let fix = freshFix() else {
            notice = .noFix
            return
        }
        if t.kind == .point && averageEnabled {
            startAveraging()
            return
        }
        addVertex(LatLon(lat: fix.lat, lon: fix.lon))
        if t.kind == .point { complete(fix: fix, skipAccuracyGate: false) }
    }

    /// Take the average as it stands, before the target count is reached. With no fix counted yet (every one was
    /// worse than the limit) it takes the current fix instead, and the accuracy check still asks about it.
    func acceptAverage() {
        if averageResult == nil {
            guard let fix = freshFix() else {
                notice = .noFix
                return
            }
            averageResult = fix
        }
        commitAverage()
    }

    /// The Finish button of a line or polygon: check the geometry and hand it on, with the current fix (if fresh)
    /// for the layer's GPS columns.
    func finish() {
        complete(fix: freshFix(), skipAccuracyGate: false)
    }

    /// Check the geometry with the engine and, when it passes, hand it on. `fix` is the fix the shape was placed at,
    /// nil for one placed by hand.
    private func complete(fix usedFix: GpsFix?, skipAccuracyGate: Bool) {
        guard let t = template, !busy else { return }
        guard let shape = Geometries.geoJSON(t.kind, thinned()) else { return }
        let placedVertices = vertices
        // Finishing stops the walk; the shape stays as it is if the engine finds a problem with it.
        stopStream()
        if stream != .off { stream = .paused }
        busy = true
        problems = []
        notice = nil
        Task {
            do {
                // A point placed at the GPS fix must meet the accuracy requirement, or the person decides.
                if t.kind == .point, !skipAccuracyGate, let usedFix, placedVertices.last == LatLon(lat: usedFix.lat, lon: usedFix.lon) {
                    let verdict = try await rules.judge(accuracyM: usedFix.accuracyM, collectionM: requirement.collectionM, userM: requirement.userM)
                    if verdict.flag, let required = verdict.requiredM {
                        busy = false
                        accuracyWarning = AccuracyWarning(fix: usedFix, requiredM: required)
                        return
                    }
                }
                let found = try await geometry.validate(shape, kind: t.kind)
                if found.isEmpty, confirmLocation, !confirming, t.kind == .point, let usedFix {
                    // The collection asks to see a point placed at the GPS fix before it is kept: Save or nudge it.
                    confirmFix = usedFix
                    confirming = true
                    busy = false
                } else if found.isEmpty {
                    let placed = PlacedFeature(template: t, geometry: shape, fix: usedFix)
                    reset()
                    onPlaced(placed)
                } else {
                    busy = false
                    problems = found
                }
            } catch {
                busy = false
                problems = [GeometryProblem(code: "engine-error")]
            }
        }
    }

    /// The confirm step's Save: keep the point where it is (at the fix, or where it was nudged to).
    func confirmSave() {
        guard confirming, !busy else { return }
        complete(fix: confirmFix, skipAccuracyGate: true)
    }

    /// The confirm step's nudge: put the point at the crosshair. A hand-placed point is no longer judged against the fix.
    func confirmMove(to center: LatLon?) {
        guard confirming, !busy else { return }
        guard let center else {
            notice = .noCenter
            return
        }
        confirmFix = nil
        vertices = [center]
        vertexAt = [nil]
        problems = []
        notice = nil
    }

    /// Leave the confirm step without keeping the point: back to placing.
    func confirmDiscard() {
        guard confirming else { return }
        confirming = false
        confirmFix = nil
        vertices = []
        vertexAt = []
        problems = []
        notice = nil
    }

    /// Back off a point that was placed at a loose fix, to try for a better one.
    func waitForBetterFix() {
        accuracyWarning = nil
        vertices = []
        vertexAt = []
    }

    /// Take the loose fix anyway; the point is stored flagged for review.
    func captureAnyway() {
        guard let w = accuracyWarning else { return }
        accuracyWarning = nil
        complete(fix: w.fix, skipAccuracyGate: true)
    }

    // MARK: streaming

    /// Start dropping vertices as the device moves. Only for a line or polygon, and only with a usable position.
    func startStream() {
        guard let t = template, t.kind != .point, stream != .running, !busy, phase == .placing else { return }
        guard source.permission == .granted else {
            notice = .noFix
            return
        }
        recorder = StreamRecorder(streamPolicy)
        lastStreamedFix = nil
        if stream == .off { streamSkipped = 0 }
        stream = .running
        notice = nil
        streamKeptAlive = keepAlive?.startKeepAlive() ?? true
        streamSub?.cancel()
        streamSub = source.fixes.sink { [weak self] fix in
            guard let self, let fix, fix.elapsedMs != self.lastStreamedFix else { return }
            self.lastStreamedFix = fix.elapsedMs
            if !self.fresh(fix) { return }
            switch self.recorder.offer(fix, last: self.vertices.last) {
            case .keep: self.addVertex(LatLon(lat: fix.lat, lon: fix.lon), streamedAt: fix.elapsedMs)
            case .skipAccuracy: self.streamSkipped += 1
            case .skip: break
            }
        }
    }

    /// Stop following the device but keep the line; hand-placed vertices still work.
    func pauseStream() {
        guard stream == .running else { return }
        stopStream()
        stream = .paused
    }

    func resumeStream() {
        guard stream == .paused else { return }
        startStream()
    }

    /// Drop the vertices streamed in the last `windowMs` (back to the last hand-placed vertex at most).
    func undoRecent(windowMs: Int64 = CaptureModel.undoWindowMs) {
        guard let newest = vertexAt.last else { return }
        guard let newestAt = newest else {
            undo()
            return
        }
        var keep = vertices.count
        while keep > 0 {
            guard let at = vertexAt[keep - 1], newestAt - at <= windowMs else { break }
            keep -= 1
        }
        if keep == vertices.count { return }
        vertices = Array(vertices.prefix(keep))
        vertexAt = Array(vertexAt.prefix(keep))
        problems = []
        notice = nil
    }

    private func stopStream() {
        streamSub?.cancel()
        streamSub = nil
        keepAlive?.stopKeepAlive()
    }

    /// Streamed runs thin, keeping the ends and every hand-placed vertex. A shape with none streamed is untouched.
    private func thinned() -> [LatLon] {
        guard vertices.count >= 3, vertexAt.contains(where: { $0 != nil }) else { return vertices }
        let hand = Set(vertexAt.indices.filter { vertexAt[$0] == nil })
        return Thin.simplify(vertices, toleranceM: Self.thinToleranceM, keep: hand).map { vertices[$0] }
    }

    // MARK: pieces

    private func addVertex(_ p: LatLon, streamedAt: Int64? = nil) {
        guard !busy, let t = template else { return }
        vertices = t.kind == .point ? [p] : vertices + [p]
        vertexAt = t.kind == .point ? [streamedAt] : vertexAt + [streamedAt]
        problems = []
        notice = nil
    }

    private func reset() {
        stopAveraging()
        stopStream()
        stream = .off
        streamSkipped = 0
        phase = .idle
        template = nil
        vertices = []
        vertexAt = []
        problems = []
        notice = nil
        busy = false
        accuracyWarning = nil
        confirming = false
        confirmFix = nil
    }

    private func fresh(_ fix: GpsFix) -> Bool { fix.ageMs(GpsFix.nowElapsedMs()) <= Self.staleAfterMs }

    private func freshFix() -> GpsFix? {
        // Full permission only, as on Android: a coarse fix is never a position to place a feature at.
        guard source.permission == .granted, let fix = source.fix, fresh(fix) else { return nil }
        return fix
    }

    private func startAveraging() {
        stopAveraging()
        var a = FixAverager(rejectOverM: rejectLimitM)
        averaging = Averaging(counted: 0, target: a.target, accuracyM: nil, rejected: 0)
        problems = []
        notice = nil
        averageSub = source.fixes.sink { [weak self] fix in
            guard let self, let fix, self.fresh(fix) else { return }
            a.add(fix)
            self.averaging = Averaging(counted: a.size, target: a.target, accuracyM: a.accuracyM, rejected: a.rejected)
            self.averageResult = a.result()
            if a.complete { self.commitAverage() }
        }
    }

    private func commitAverage() {
        guard let result = averageResult else { return }
        stopAveraging()
        addVertex(LatLon(lat: result.lat, lon: result.lon))
        complete(fix: result, skipAccuracyGate: false)
    }

    private func stopAveraging() {
        averageSub?.cancel()
        averageSub = nil
        averageResult = nil
        if averaging != nil { averaging = nil }
    }
}
