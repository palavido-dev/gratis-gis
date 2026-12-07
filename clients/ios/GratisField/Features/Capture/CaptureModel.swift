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
    var id: String = UUID().uuidString
}

enum CapturePhase: Equatable { case idle, pickTemplate, placing }

/// The running average of a point being placed at the GPS fix.
struct Averaging: Equatable {
    var counted: Int
    var target: Int
    var accuracyM: Double?
    var rejected = 0
}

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
/// passes the crosshair position in and draws `vertices` itself. Mirrors Android's `CaptureViewModel`; streaming,
/// resuming a killed shape and drafts arrive in later slices.
@MainActor
final class CaptureModel: ObservableObject {
    /// A fix older than this while GPS is on means the signal is lost (Android's `STALE_AFTER_MS`).
    static let staleAfterMs: Int64 = 10_000
    /// Under trees a phone gives 6 to 15 m: with no requirement set, an average keeps fixes up to this.
    static let averageFallbackRejectM = 10.0

    @Published private(set) var phase: CapturePhase = .idle
    @Published private(set) var templates: [CaptureTemplate] = []
    @Published private(set) var template: CaptureTemplate?
    @Published private(set) var vertices: [LatLon] = []
    /// Whether "My location" on a point averages fixes first.
    @Published var averageEnabled = false
    @Published private(set) var averaging: Averaging?
    @Published private(set) var problems: [GeometryProblem] = []
    @Published private(set) var notice: CaptureNotice?
    @Published private(set) var busy = false
    /// Set while a point placed at a too-loose fix waits for "Wait for a better fix" or "Capture anyway".
    @Published private(set) var accuracyWarning: AccuracyWarning?

    /// Fixes worse than this are left out of an average: the collection's requirement, else the fallback.
    private(set) var rejectLimitM = CaptureModel.averageFallbackRejectM

    private let source: FixSource
    private let rules: GpsRuling
    private let geometry: GeometryChecking
    private let onPlaced: (PlacedFeature) -> Void
    private var averageResult: GpsFix?
    private var averageSub: AnyCancellable?
    private var requirement = (collectionM: Double?.none, userM: Double?.none)

    init(source: FixSource, rules: GpsRuling, geometry: GeometryChecking, onPlaced: @escaping (PlacedFeature) -> Void) {
        self.source = source
        self.rules = rules
        self.geometry = geometry
        self.onPlaced = onPlaced
    }

    /// The layers that can be added to on the collection on screen.
    func setTemplates(_ list: [CaptureTemplate]) {
        if let current = template, !list.contains(where: { $0.id == current.id }) {
            // The collection changed under a half-placed feature: start over.
            reset()
        }
        templates = list
    }

    /// The collection's required accuracy and the person's own stricter one for this device. The shared engine
    /// picks the stricter and never the looser, and that decides both the point warning and the average's limit.
    func setRequirement(collectionM: Double?, userM: Double?) async {
        requirement = (collectionM, userM)
        let resolved = try? await rules.judge(accuracyM: nil, collectionM: collectionM, userM: userM).requiredM
        rejectLimitM = resolved ?? Self.averageFallbackRejectM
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
        template = t
        vertices = []
        averaging = nil
        problems = []
        notice = nil
        accuracyWarning = nil
        phase = .placing
    }

    func cancel() {
        reset()
    }

    /// Drop the last vertex (or stop an average in progress).
    func undo() {
        if averaging != nil {
            stopAveraging()
            return
        }
        guard !vertices.isEmpty else { return }
        vertices.removeLast()
        problems = []
        notice = nil
    }

    /// The crosshair commit. A point is placed and finished; a line or polygon gets a vertex.
    func placeAtCrosshair(_ center: LatLon?) {
        guard let t = template else { return }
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
        guard let t = template else { return }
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
        guard let shape = Geometries.geoJSON(t.kind, vertices) else { return }
        let placedVertices = vertices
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
                if found.isEmpty {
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

    /// Back off a point that was placed at a loose fix, to try for a better one.
    func waitForBetterFix() {
        accuracyWarning = nil
        vertices = []
    }

    /// Take the loose fix anyway; the point is stored flagged for review.
    func captureAnyway() {
        guard let w = accuracyWarning else { return }
        accuracyWarning = nil
        complete(fix: w.fix, skipAccuracyGate: true)
    }

    // MARK: pieces

    private func addVertex(_ p: LatLon) {
        guard !busy, let t = template else { return }
        vertices = t.kind == .point ? [p] : vertices + [p]
        problems = []
        notice = nil
    }

    private func reset() {
        stopAveraging()
        phase = .idle
        template = nil
        vertices = []
        problems = []
        notice = nil
        busy = false
        accuracyWarning = nil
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
