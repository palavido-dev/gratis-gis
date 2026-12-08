// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The crosshair, the hint and the buttons on top of the map while a feature's shape is moved. Everything it shows
/// comes from `MoveModel`; it changes nothing itself.
struct MoveOverlay: View {
    @ObservedObject var model: MoveModel
    /// Where the map is looking.
    let center: LatLon?
    let onDone: () -> Void
    let onCancel: () -> Void

    var body: some View {
        ZStack {
            Image(systemName: "plus")
                .font(.system(size: 28, weight: .light))
                .foregroundStyle(Contour.ink)
                .shadow(color: .white, radius: 2)
                .accessibilityLabel(Text("capture_reticle"))
                .allowsHitTesting(false)
            VStack(spacing: 0) {
                topBar
                Spacer()
                bottomBar
            }
        }
    }

    private var hint: String {
        if model.isPoint { return String(localized: "move_hint_point") }
        guard let picked = model.edit.selected else { return String(localized: "move_hint_pick") }
        return String(format: String(localized: "move_hint_picked"), picked + 1, model.edit.vertices.count)
    }

    private var topBar: some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            Text(verbatim: hint).font(FieldFont.secondary).foregroundStyle(Contour.ink)
            ForEach(Array(model.problems.enumerated()), id: \.offset) { _, p in
                Text(verbatim: CaptureOverlay.problemText(p)).font(FieldFont.caption).foregroundStyle(Contour.danger)
            }
            if model.noCenter {
                Text("capture_notice_no_center").font(FieldFont.caption).foregroundStyle(Contour.danger)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(Spacing.s12)
        .background(.regularMaterial)
    }

    private var bottomBar: some View {
        VStack(spacing: Spacing.s8) {
            if model.isPoint || model.edit.selected != nil {
                Button { model.moveHere(at: center) } label: { Text("move_here").frame(maxWidth: .infinity) }
                    .buttonStyle(.borderedProminent)
            } else {
                Button { model.pick(at: center) } label: { Text("move_pick").frame(maxWidth: .infinity) }
                    .buttonStyle(.borderedProminent)
            }
            HStack(spacing: Spacing.s8) {
                Button("capture_cancel", role: .cancel, action: onCancel)
                Spacer()
                Button("move_start_over") { model.startOver() }.disabled(!model.changed)
                Button("move_done", action: onDone).buttonStyle(.borderedProminent).disabled(!model.changed || model.busy)
            }
        }
        .padding(Spacing.s12)
        .background(.regularMaterial)
        .background(GeometryReader { Color.clear.preference(key: PlacingBarHeightKey.self, value: $0.size.height) })
    }
}
