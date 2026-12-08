// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The crosshair, the hint and the buttons on top of the map while a feature's shape is moved. Everything it shows
/// comes from `MoveModel`; it changes nothing itself.
struct MoveOverlay: View {
    @ObservedObject var model: MoveModel
    @ObservedObject var location: LocationService
    @State private var fastHold: LocationHold?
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
        // Placing a vertex at the receiver wants it at its fastest while this is up.
        .onAppear { if fastHold == nil { fastHold = location.requestFastUpdates() } }
        .onDisappear {
            fastHold?.release()
            fastHold = nil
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
            if model.noFix {
                Text("capture_notice_no_fix").font(FieldFont.caption).foregroundStyle(Contour.danger)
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
            let hasVertex = model.edit.selected != nil
            HStack(spacing: Spacing.s8) {
                if !model.isPoint {
                    if hasVertex {
                        Button { model.pick(at: center) } label: { Text("move_pick").frame(maxWidth: .infinity) }
                            .buttonStyle(.bordered)
                    } else {
                        Button { model.pick(at: center) } label: { Text("move_pick").frame(maxWidth: .infinity) }
                            .buttonStyle(.borderedProminent)
                    }
                }
                Button { model.moveHere(at: center) } label: { Text("move_here").frame(maxWidth: .infinity) }
                    .buttonStyle(.borderedProminent).disabled(!hasVertex)
            }
            Button { model.moveToFix(location.fix) } label: { Text("capture_my_location").frame(maxWidth: .infinity) }
                .buttonStyle(.bordered).disabled(!hasVertex || location.permission != .granted)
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
