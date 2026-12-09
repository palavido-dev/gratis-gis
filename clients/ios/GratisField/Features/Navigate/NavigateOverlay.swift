// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Walk to a feature: the straight-line distance, an arrow that points toward it relative to the way the person is
/// heading, and the fix accuracy beside the distance. Not routing. The compass steers the arrow while standing, the GPS
/// course once walking. Sits at the top of the map. Android's `NavigateOverlay`.
struct NavigateOverlay: View {
    @ObservedObject var location: LocationService
    @StateObject private var compass = CompassService()
    let geometry: JSONValue?
    let title: String
    let onClose: () -> Void
    @State private var fastHold: LocationHold?

    var body: some View {
        // A one-second tick so a signal that drops shows within a second or two.
        TimelineView(.periodic(from: .now, by: 1)) { _ in
            panel(NavigationState.make(fix: location.permission == .granted ? location.fix : nil,
                                       nowElapsedMs: GpsFix.nowElapsedMs(), geometry: geometry, compass: compass.degrees))
        }
        .onAppear {
            if fastHold == nil { fastHold = location.requestFastUpdates() }
            compass.start()
            UIApplication.shared.isIdleTimerDisabled = true
        }
        .onDisappear {
            fastHold?.release()
            fastHold = nil
            compass.stop()
            UIApplication.shared.isIdleTimerDisabled = false
        }
    }

    private func distanceText(_ s: NavigationState) -> String {
        if s.stale { return String(localized: "navigate_stale") }
        if s.here == nil { return String(localized: "navigate_waiting") }
        if s.arrived { return String(localized: "navigate_arrived") }
        return Measure.formatLength(s.distance ?? 0)
    }

    private func panel(_ s: NavigationState) -> some View {
        VStack(alignment: .leading, spacing: Spacing.s8) {
            HStack(spacing: Spacing.s12) {
                NavigateArrow(turn: s.turn, arrived: s.arrived)
                    .frame(width: 72, height: 72)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: Spacing.s4) {
                    Text(String(format: String(localized: "navigate_heading_to"), title)).font(FieldFont.label)
                        .foregroundStyle(Contour.muted).lineLimit(1)
                    Text(verbatim: distanceText(s)).font(FieldFont.headline).foregroundStyle(Contour.ink)
                        .accessibilityIdentifier("navigate.distance")
                    if s.here != nil, let accuracy = s.accuracy {
                        Text(String(format: String(localized: "navigate_accuracy"), Measure.formatLength(accuracy)))
                            .font(FieldFont.caption).foregroundStyle(Contour.muted)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                Button(action: onClose) {
                    Text("navigate_stop").font(FieldFont.rowTitle).foregroundStyle(Contour.accent)
                        .frame(minWidth: Spacing.touchTarget, minHeight: Spacing.touchTarget)
                }
            }
            if s.here != nil && !s.arrived { notes(s) }
        }
        .padding(Spacing.s12)
        .background(Contour.surface1, in: RoundedRectangle(cornerRadius: Radius.md))
        .shadow(radius: 4, y: 2)
        .padding(Spacing.s12)
    }

    @ViewBuilder
    private func notes(_ s: NavigationState) -> some View {
        if s.heading.source == .none {
            note("navigate_no_compass", warn: false)
        } else {
            note(s.heading.source == .course ? "navigate_using_course" : "navigate_using_compass", warn: false)
        }
        if compass.unsteady { note("navigate_calibrate", warn: true) }
        if s.rough { note("navigate_gps_rough", warn: true) }
    }

    private func note(_ key: LocalizedStringKey, warn: Bool) -> some View {
        Text(key).font(FieldFont.caption).foregroundStyle(warn ? Contour.danger : Contour.muted)
    }
}

/// The arrow: a kite that points up and is turned by `turn` degrees; a dot once arrived; faint with no heading yet.
private struct NavigateArrow: View {
    let turn: Double?
    let arrived: Bool

    var body: some View {
        GeometryReader { geo in
            let w = min(geo.size.width, geo.size.height)
            if arrived {
                Circle().fill(Contour.accent).frame(width: w * 0.6, height: w * 0.6).frame(width: w, height: w)
            } else {
                KiteShape().fill(Contour.accent.opacity(turn == nil ? 0.3 : 1))
                    .frame(width: w, height: w)
                    .rotationEffect(.degrees(turn ?? 0))
            }
        }
    }
}

private struct KiteShape: Shape {
    func path(in rect: CGRect) -> Path {
        let w = rect.width
        var p = Path()
        p.move(to: CGPoint(x: rect.minX + w / 2, y: rect.minY + w * 0.08))
        p.addLine(to: CGPoint(x: rect.minX + w * 0.82, y: rect.minY + w * 0.88))
        p.addLine(to: CGPoint(x: rect.minX + w / 2, y: rect.minY + w * 0.70))
        p.addLine(to: CGPoint(x: rect.minX + w * 0.18, y: rect.minY + w * 0.88))
        p.closeSubpath()
        return p
    }
}
