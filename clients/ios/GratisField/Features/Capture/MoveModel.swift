// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Moving the shape of a feature that is already on the map: pick a vertex, pan the map so the crosshair is where it
/// should go, tap Move here, repeat, then Done. A point has one vertex and needs no picking. The shape is checked by
/// the engine before it is handed back. Android's `GeometryEditViewModel`.
@MainActor
final class MoveModel: ObservableObject {
    @Published private(set) var edit: VertexEdit
    @Published private(set) var problems: [GeometryProblem] = []
    @Published private(set) var busy = false
    /// There is no map centre yet to place at.
    @Published private(set) var noCenter = false
    /// My location was tapped with no fresh fix.
    @Published private(set) var noFix = false

    private let geometry: GeometryChecking

    init(edit: VertexEdit, geometry: GeometryChecking) {
        self.edit = edit
        self.geometry = geometry
    }

    var isPoint: Bool { edit.kind == .point }
    var changed: Bool { edit.changed }

    /// Ring the vertex nearest the crosshair.
    func pick(at center: LatLon?) {
        guard let center else { noCenter = true; return }
        noCenter = false
        edit = edit.selecting(edit.nearest(to: center))
    }

    /// Put the picked vertex (the only one of a point) where the crosshair is, and let go of it.
    func moveHere(at center: LatLon?) {
        guard let center else { noCenter = true; return }
        noCenter = false
        problems = []
        // The vertex stays picked, so a placement can be nudged again without picking it afresh.
        edit = edit.movingSelected(to: center)
    }

    /// Put the picked vertex at the receiver's position; a missing or stale fix is noted instead.
    func moveToFix(_ fix: GpsFix?) {
        guard let fix, fix.ageMs(GpsFix.nowElapsedMs()) <= CaptureModel.staleAfterMs else { noFix = true; return }
        noFix = false
        problems = []
        edit = edit.movingSelected(to: LatLon(lat: fix.lat, lon: fix.lon))
    }

    func startOver() {
        noFix = false
        problems = []
        edit = edit.reset()
    }

    /// The shape to save, or nil when it did not change or the engine found a problem (shown in `problems`).
    func finish() async -> JSONValue? {
        guard edit.changed, let shape = edit.geoJSON else { return nil }
        busy = true
        defer { busy = false }
        do {
            problems = try await geometry.validate(shape, kind: edit.kind)
        } catch {
            problems = [GeometryProblem(code: "engine-error", need: nil, have: nil)]
        }
        return problems.isEmpty ? shape : nil
    }
}
