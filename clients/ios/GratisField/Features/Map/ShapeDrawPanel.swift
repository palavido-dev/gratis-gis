// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// A path or area being drawn on the map over a form (see `MapPicker.shape`). Mirrors Android's `DrawShapeScreen`.
struct ShapeDraw {
    let kind: GeometryKind
    /// The points the question holds, or the unfinished drawing kept from before ("Continue drawing").
    let start: [LatLon]
    /// The question being drawn, and the form's walker (nil where the screen cannot walk).
    var key = ""
    var walker: ShapeWalker?
    /// The receiver's usable fix, or nil with none (an old fix is none).
    var fix: () -> GpsFix? = { nil }
    /// The accuracy the collection (or the person's stricter setting) asks for when `fix` is looser than it, else nil.
    var looseRequirement: (GpsFix) async -> Double? = { _ in nil }
    /// Called with the points as they change, so backing out keeps them.
    let onChange: ([LatLon]) -> Void
    /// Done: the points as they stand (empty clears the answer).
    let onDone: ([LatLon]) -> Void
    let onCancel: () -> Void
}

/// The cross over the middle of the map and the panel that takes its points. The person moves the map until the cross is
/// on a point and taps Add point, adds where they stand, or walks the line and a point is added every few metres (the walk
/// belongs to the form, so it goes on with the phone locked).
struct ShapeDrawPanel: View {
    let draw: ShapeDraw
    @Binding var vertices: [LatLon]
    let center: LatLon?
    /// The point under the cross, snapped onto a nearby feature when the person has snapping on.
    let snap: (LatLon?) -> LatLon?
    let snapped: Bool
    let moveTo: (LatLon) -> Void

    @State private var noFix = false
    @State private var walking = false
    /// What was drawn before "Remove the last points" took some off, so the next Undo brings them all back.
    @State private var removed: [LatLon]?
    /// The position just added with "Add my location" was looser than the requirement: how loose, and what is asked.
    @State private var loose: (accuracyM: Double?, requiredM: Double)?

    private var area: Bool { draw.kind == .polygon }
    private var minVertices: Int { ShapeAnswer.minVertices(draw.kind) }
    private var full: Bool { !ShapeAnswer.hasRoom(vertices) }
    private var crosses: Bool { ShapeAnswer.crossesItself(draw.kind, vertices) }
    private var noArea: Bool { !crosses && ShapeAnswer.enclosesNothing(draw.kind, vertices) }
    /// Offered only when it takes off a few points (a third at most); a mistake further back needs a corner moved.
    private var trimmed: [LatLon]? {
        guard crosses, let t = ShapeAnswer.withoutCrossing(draw.kind, vertices), (vertices.count - t.count) * 3 <= vertices.count else { return nil }
        return t
    }

    var body: some View {
        ZStack {
            Reticle(snapped: snapped).frame(width: 72, height: 72).allowsHitTesting(false)
            VStack(spacing: Spacing.s8) {
                Text(verbatim: readout).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("form.shape.readout")
                Text(walking ? "shape_walking" : (area ? "shape_hint_area" : "shape_hint_path")).font(FieldFont.secondary).foregroundStyle(Contour.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if let walker = draw.walker {
                    WalkStatus(walker: walker, key: draw.key, vertices: $vertices, walking: $walking)
                }
                if noFix {
                    Text("shape_no_fix").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.shape.nofix")
                }
                if crosses {
                    Text("shape_crosses").font(FieldFont.secondary).foregroundStyle(Contour.danger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.shape.crosses")
                    if let trimmed {
                        let count = vertices.count - trimmed.count
                        Button { loose = nil; let before = vertices; vertices = trimmed; removed = before } label: {
                            Text(verbatim: String.localizedStringWithFormat(NSLocalizedString("shape_fix_crossing", comment: ""), count)).frame(maxWidth: .infinity)
                        }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("form.shape.fixcrossing")
                    }
                } else if noArea {
                    Text("shape_no_area").font(FieldFont.secondary).foregroundStyle(Contour.danger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.shape.noarea")
                }
                if let loose {
                    Text(String(format: String(localized: "shape_loose_fix"), CaptureOverlay.metres(loose.accuracyM), CaptureOverlay.metres(loose.requiredM)))
                        .font(FieldFont.secondary).foregroundStyle(Contour.danger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.shape.loose")
                }
                HStack(spacing: Spacing.s8) {
                    Button { loose = nil; removed = nil; if let at = snap(center) { vertices.append(at) } } label: { Text("shape_add_point").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent)
                        .disabled(center == nil || full || walking)
                        .accessibilityIdentifier("form.shape.add")
                    Button { addMyLocation() } label: { Text("shape_use_location").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .disabled(full || walking)
                        .accessibilityIdentifier("form.shape.here")
                }
                HStack(spacing: Spacing.s8) {
                    if let walker = draw.walker {
                        Button { toggleWalk(walker) } label: { Text(walking ? "shape_walk_stop" : "shape_walk").frame(maxWidth: .infinity) }
                            .buttonStyle(.bordered)
                            .disabled(!walking && full)
                            .accessibilityIdentifier("form.shape.walk")
                    }
                    Button {
                        loose = nil
                        if let back = removed { vertices = back; removed = nil } else if !vertices.isEmpty { vertices.removeLast() }
                    } label: { Text("shape_undo").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .disabled(vertices.isEmpty || walking)
                        .accessibilityIdentifier("form.shape.undo")
                    Button { loose = nil; removed = nil; vertices = [] } label: { Text("shape_clear_all").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .disabled(vertices.isEmpty || walking)
                        .accessibilityIdentifier("form.shape.clear")
                }
                HStack(spacing: Spacing.s8) {
                    Button { stopWalk(); draw.onCancel() } label: { Text("capture_cancel").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("form.shape.back")
                    // An emptied map clears the answer; fewer points than the minimum cannot be one, so Done waits.
                    Button { let points = walkedPoints(); stopWalk(); draw.onDone(points) } label: { Text("shape_done").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent)
                        .disabled(!vertices.isEmpty && vertices.count < minVertices)
                        .accessibilityIdentifier("form.shape.done")
                }
            }
            .padding(Spacing.s12)
            .background(.regularMaterial)
            .frame(maxHeight: .infinity, alignment: .bottom)
        }
        .onChange(of: vertices) { draw.onChange($0) }
    }

    private func toggleWalk(_ walker: ShapeWalker) {
        loose = nil
        removed = nil
        noFix = false
        if walking { stopWalk() } else { walker.start(key: draw.key, current: vertices) }
    }

    /// Stop the walk; the points walked so far stay.
    private func stopWalk() {
        guard let walker = draw.walker, walker.isWalking(draw.key) else { return }
        walker.stop()
    }

    /// The points as the walk has them (the walk may be a moment ahead of the screen).
    private func walkedPoints() -> [LatLon] {
        if let walker = draw.walker, walker.isWalking(draw.key) { return walker.points }
        return vertices
    }

    private var readout: String {
        var text = String.localizedStringWithFormat(NSLocalizedString("shape_points", comment: ""), vertices.count)
        if let size = ShapeAnswer.measure(draw.kind, vertices) { text += ", \(size)" }
        if vertices.count < minVertices { text += ". " + String(localized: area ? "shape_need_area" : "shape_need_path") }
        if full { text += ". " + String(localized: "shape_full") }
        return text
    }

    private func addMyLocation() {
        guard let f = draw.fix() else { noFix = true; return }
        noFix = false
        let at = LatLon(lat: f.lat, lon: f.lon)
        vertices.append(at)
        moveTo(at)
        // A loose position is still added (Undo takes it back), and the screen says how loose it is.
        loose = nil
        removed = nil
        Task {
            if let required = await draw.looseRequirement(f) { loose = (f.accuracyM, required) }
        }
    }
}

/// What a walk says while it runs: nothing is hidden when no point is being recorded, so nobody walks a line that is not
/// being kept. It also brings the walk's points onto the map.
private struct WalkStatus: View {
    @ObservedObject var walker: ShapeWalker
    let key: String
    @Binding var vertices: [LatLon]
    @Binding var walking: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            if walker.state.key == key {
                if walker.state.waitingForBetterFix {
                    Text(String(format: String(localized: "shape_walk_waiting"), CaptureOverlay.metresWhole(walker.state.requiredM)))
                        .font(FieldFont.secondary).foregroundStyle(Contour.danger)
                        .accessibilityIdentifier("form.shape.waiting")
                }
                if walker.state.skipped > 0 {
                    Text(String.localizedStringWithFormat(NSLocalizedString("shape_walk_skipped", comment: ""), walker.state.skipped,
                                                          CaptureOverlay.metresWhole(walker.state.requiredM)))
                        .font(FieldFont.secondary).foregroundStyle(Contour.ink)
                }
                if walker.state.noFix {
                    Text("shape_walk_no_gps").font(FieldFont.secondary).foregroundStyle(Contour.danger)
                        .accessibilityIdentifier("form.shape.walknofix")
                }
                if !walker.state.keptAlive {
                    Text("shape_walk_not_kept").font(FieldFont.secondary).foregroundStyle(Contour.danger)
                }
            } else if walker.state.noFix {
                Text("shape_walk_no_gps").font(FieldFont.secondary).foregroundStyle(Contour.danger)
                    .accessibilityIdentifier("form.shape.walknofix")
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .onReceive(walker.$points) { if walker.isWalking(key) { vertices = $0 } }
        .onReceive(walker.$state) { walking = $0.key == key }
        .onAppear { walking = walker.isWalking(key) }
    }
}
