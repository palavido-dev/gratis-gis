// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// A path or area being drawn on the map over a form (see `MapPicker.shape`). Mirrors Android's `DrawShapeScreen`.
struct ShapeDraw {
    let kind: GeometryKind
    /// The points the question holds, or the unfinished drawing kept from before ("Continue drawing").
    let start: [LatLon]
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
/// on a point and taps Add point, or adds where they stand.
struct ShapeDrawPanel: View {
    let draw: ShapeDraw
    @Binding var vertices: [LatLon]
    let center: LatLon?
    /// The point under the cross, snapped onto a nearby feature when the person has snapping on.
    let snap: (LatLon?) -> LatLon?
    let snapped: Bool
    let moveTo: (LatLon) -> Void

    @State private var noFix = false
    /// The position just added with "Add my location" was looser than the requirement: how loose, and what is asked.
    @State private var loose: (accuracyM: Double?, requiredM: Double)?

    private var area: Bool { draw.kind == .polygon }
    private var minVertices: Int { ShapeAnswer.minVertices(draw.kind) }
    private var full: Bool { !ShapeAnswer.hasRoom(vertices) }
    private var crosses: Bool { ShapeAnswer.crossesItself(draw.kind, vertices) }

    var body: some View {
        ZStack {
            Reticle(snapped: snapped).frame(width: 72, height: 72).allowsHitTesting(false)
            VStack(spacing: Spacing.s8) {
                Text(verbatim: readout).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("form.shape.readout")
                Text(area ? "shape_hint_area" : "shape_hint_path").font(FieldFont.secondary).foregroundStyle(Contour.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if noFix {
                    Text("shape_no_fix").font(FieldFont.secondary).foregroundStyle(Contour.muted)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.shape.nofix")
                }
                if crosses {
                    Text("shape_crosses").font(FieldFont.secondary).foregroundStyle(Contour.danger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.shape.crosses")
                    if let trimmed = ShapeAnswer.withoutCrossing(draw.kind, vertices) {
                        Button { vertices = trimmed; loose = nil } label: { Text("shape_fix_crossing").frame(maxWidth: .infinity) }
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("form.shape.fixcrossing")
                    }
                }
                if let loose {
                    Text(String(format: String(localized: "shape_loose_fix"), CaptureOverlay.metres(loose.accuracyM), CaptureOverlay.metres(loose.requiredM)))
                        .font(FieldFont.secondary).foregroundStyle(Contour.danger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.shape.loose")
                }
                HStack(spacing: Spacing.s8) {
                    Button { loose = nil; if let at = snap(center) { vertices.append(at) } } label: { Text("shape_add_point").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent)
                        .disabled(center == nil || full)
                        .accessibilityIdentifier("form.shape.add")
                    Button { addMyLocation() } label: { Text("shape_use_location").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .disabled(full)
                        .accessibilityIdentifier("form.shape.here")
                }
                HStack(spacing: Spacing.s8) {
                    Button { loose = nil; if !vertices.isEmpty { vertices.removeLast() } } label: { Text("shape_undo").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .disabled(vertices.isEmpty)
                        .accessibilityIdentifier("form.shape.undo")
                    Button { loose = nil; vertices = [] } label: { Text("shape_clear_all").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .disabled(vertices.isEmpty)
                        .accessibilityIdentifier("form.shape.clear")
                }
                HStack(spacing: Spacing.s8) {
                    Button { draw.onCancel() } label: { Text("capture_cancel").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("form.shape.back")
                    // An emptied map clears the answer; fewer points than the minimum cannot be one, so Done waits.
                    Button { draw.onDone(vertices) } label: { Text("shape_done").frame(maxWidth: .infinity) }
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
        Task {
            if let required = await draw.looseRequirement(f) { loose = (f.accuracyM, required) }
        }
    }
}
