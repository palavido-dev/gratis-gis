// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// A route being planned on the map over a form (see `MapPicker.route`). Mirrors Android's `DrawRouteScreen`.
struct RouteDraw {
    /// What the question holds now, or nil with none yet.
    let start: RouteAnswer.Route?
    /// True when the question holds an answer this phone cannot read: it is kept as it is unless a new route is planned.
    var unreadable = false
    /// The fewest and most stops, the ways of travelling offered and the one a new route starts with.
    let minStops: Int
    let maxStops: Int
    let offered: [String]
    let startProfile: String
    /// The receiver's usable fix, or nil with none (an old fix is none).
    var fix: () -> GpsFix? = { nil }
    /// The accuracy the collection (or the person's stricter setting) asks for when `fix` is looser than it, else nil.
    var looseRequirement: (GpsFix) async -> Double? = { _ in nil }
    /// Done: the stops and way of travelling as they stand (nil clears the answer). Not called when nothing changed.
    let onDone: ([LatLon], String) -> Void
    let onClear: () -> Void
    let onCancel: () -> Void
}

/// The cross over the middle of the map and the panel that takes the stops. The person moves the map until the cross is on
/// a stop and taps Add stop (or adds where they stand), orders or removes stops in the list and picks how they travel.
/// Between the stops the map shows a dotted straight line: the portal draws the road after the record is sent, and a route
/// it already drew is shown as that road. Saving never waits for it, and a phone never writes the line.
struct RouteDrawPanel: View {
    let draw: RouteDraw
    @Binding var stops: [LatLon]
    @Binding var profile: String
    /// The index of the stop ringed on the map, or nil.
    @Binding var selected: Int?
    let center: LatLon?
    /// The point under the cross, snapped onto a nearby feature when the person has snapping on (nil leaves it as it is).
    let snap: (LatLon?) -> LatLon?
    let snapped: Bool
    let moveTo: (LatLon) -> Void

    @State private var note: String?
    @State private var fixNote: String?
    @State private var noFix = false

    private var unchanged: Bool { RouteAnswer.sameAs(draw.start, stops: stops, profile: profile) }
    private var problem: RouteAnswer.Problem? { RouteAnswer.problem(stops, min: draw.minStops, max: draw.maxStops) }
    /// The portal's line shows only while the stops and the way of travelling are the ones it was drawn for.
    private var state: RouteAnswer.LineState? { unchanged ? draw.start?.state : nil }
    private var figures: RouteAnswer.Road? { unchanged ? draw.start?.road : nil }

    var body: some View {
        ZStack {
            Reticle(snapped: snapped).frame(width: 72, height: 72).allowsHitTesting(false)
            VStack(spacing: Spacing.s8) {
                Text(verbatim: readout).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .accessibilityIdentifier("form.route.readout")
                if stops.count >= 2, state != .engine {
                    Text(LocalizedStringKey(state == .straight ? "route_state_straight" : "route_state_pending")).font(FieldFont.secondary).foregroundStyle(Contour.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.route.state")
                }
                Text("route_hint").font(FieldFont.secondary).foregroundStyle(Contour.ink)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if draw.unreadable && stops.isEmpty {
                    Text("route_unreadable").font(FieldFont.secondary).foregroundStyle(Contour.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.route.unreadable")
                }
                if problem == .samePlace {
                    Text("route_same_place").font(FieldFont.secondary).foregroundStyle(Contour.danger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.route.problem")
                } else if problem == .tooFew, !stops.isEmpty {
                    Text(verbatim: String(format: String(localized: "route_too_few"), draw.minStops)).font(FieldFont.secondary).foregroundStyle(Contour.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.route.problem")
                }
                if let note {
                    Text(verbatim: note).font(FieldFont.secondary).foregroundStyle(Contour.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.route.note")
                }
                if let fixNote {
                    Text(verbatim: fixNote).font(FieldFont.secondary).foregroundStyle(Contour.ink)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.route.fixnote")
                }
                if noFix {
                    Text("shape_no_fix").font(FieldFont.secondary).foregroundStyle(Contour.danger)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("form.route.nofix")
                }
                if draw.offered.count > 1 {
                    VStack(alignment: .leading, spacing: Spacing.s4) {
                        Text("route_travel_by").font(FieldFont.secondary).foregroundStyle(Contour.ink)
                        Picker("route_travel_by", selection: $profile) {
                            ForEach(draw.offered, id: \.self) { p in Text(profileName(p)).tag(p) }
                        }
                        .pickerStyle(.segmented)
                        .accessibilityIdentifier("form.route.profile")
                    }
                }
                ScrollView {
                    VStack(spacing: 0) {
                        ForEach(Array(stops.enumerated()), id: \.offset) { i, p in stopRow(i, p) }
                    }
                }
                .frame(maxHeight: 150)
                .accessibilityIdentifier("form.route.stops")
                HStack(spacing: Spacing.s8) {
                    Button { fixNote = nil; noFix = false; if let center { add(snap(center) ?? center) } } label: { Text("route_add_stop").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent)
                        .disabled(center == nil || stops.count >= draw.maxStops)
                        .accessibilityIdentifier("form.route.add")
                    Button { useMyLocation() } label: { Text("route_use_location").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .disabled(stops.count >= draw.maxStops)
                        .accessibilityIdentifier("form.route.here")
                    Button { stops = []; selected = nil; note = nil; fixNote = nil } label: { Text("shape_clear_all").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .disabled(stops.isEmpty)
                        .accessibilityIdentifier("form.route.clear")
                }
                HStack(spacing: Spacing.s8) {
                    Button { draw.onCancel() } label: { Text("capture_cancel").frame(maxWidth: .infinity) }
                        .buttonStyle(.bordered)
                        .accessibilityIdentifier("form.route.back")
                    Button { done() } label: { Text("shape_done").frame(maxWidth: .infinity) }
                        .buttonStyle(.borderedProminent)
                        .disabled(!stops.isEmpty && problem != nil)
                        .accessibilityIdentifier("form.route.done")
                }
            }
            .padding(Spacing.s12)
            .background(.regularMaterial)
            .frame(maxHeight: .infinity, alignment: .bottom)
        }
    }

    private func stopRow(_ i: Int, _ p: LatLon) -> some View {
        HStack(spacing: Spacing.s4) {
            Button {
                selected = i
                moveTo(p)
            } label: {
                Text(verbatim: String(format: String(localized: "route_stop"), i + 1))
                    .font(i == selected ? FieldFont.rowTitle : FieldFont.body).foregroundStyle(Contour.ink)
                    .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            }
            .accessibilityIdentifier("form.route.stop.\(i)")
            iconButton("arrow.up", String(format: String(localized: "route_move_up"), i + 1), "form.route.up.\(i)", enabled: i > 0) {
                stops = RouteAnswer.move(stops, from: i, to: i - 1); selected = i - 1
            }
            iconButton("arrow.down", String(format: String(localized: "route_move_down"), i + 1), "form.route.down.\(i)", enabled: i < stops.count - 1) {
                stops = RouteAnswer.move(stops, from: i, to: i + 1); selected = i + 1
            }
            iconButton("scope", String(format: String(localized: "route_move_center"), i + 1), "form.route.center.\(i)", enabled: center != nil) {
                if let center {
                    let at = snap(center) ?? center
                    stops[i] = LatLon(lat: at.lat, lon: ShapeAnswer.wrapLon(at.lon)); selected = i
                }
            }
            iconButton("xmark", String(format: String(localized: "route_remove"), i + 1), "form.route.remove.\(i)", enabled: true) {
                stops.remove(at: i); selected = nil; note = nil
            }
        }
    }

    private func iconButton(_ symbol: String, _ label: String, _ id: String, enabled: Bool, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Image(systemName: symbol).frame(width: 44, height: 44)
        }
        .buttonStyle(.bordered)
        .disabled(!enabled)
        .accessibilityLabel(label)
        .accessibilityIdentifier(id)
    }

    private func profileName(_ p: String) -> String {
        switch p {
        case "pedestrian": return String(localized: "route_pedestrian")
        case "bicycle": return String(localized: "route_bicycle")
        default: return String(localized: "route_auto")
        }
    }

    /// What the line is, in words: the road's figures once the portal drew it, else the straight length.
    private var readout: String {
        if stops.count < 2 { return String(localized: "route_no_stops") }
        if state == .engine, let figures {
            return String(format: String(localized: "route_road_figures"), Measure.formatLength(figures.meters), RouteAnswer.timeText(figures.seconds))
        }
        return String(format: String(localized: "route_straight_figures"), Measure.formatLength(RouteAnswer.straightMeters(stops)))
    }

    private func add(_ at: LatLon) {
        if stops.count >= draw.maxStops {
            note = String(format: String(localized: "route_too_many"), draw.maxStops)
            return
        }
        note = nil
        stops.append(LatLon(lat: at.lat, lon: ShapeAnswer.wrapLon(at.lon)))
        selected = stops.count - 1
    }

    private func useMyLocation() {
        fixNote = nil
        guard let f = draw.fix() else { noFix = true; return }
        noFix = false
        let at = LatLon(lat: f.lat, lon: f.lon)
        add(at)
        moveTo(at)
        let accuracy = CaptureOverlay.metres(f.accuracyM)
        fixNote = String(format: String(localized: "buffer_accuracy"), accuracy)
        Task {
            if let required = await draw.looseRequirement(f) {
                fixNote = String(format: String(localized: "buffer_accuracy_loose"), accuracy, CaptureOverlay.metres(required))
            }
        }
    }

    private func done() {
        if stops.isEmpty {
            // Nothing planned: an answer that was there is cleared, one that could not be read is left alone.
            if draw.unreadable { draw.onCancel() } else { draw.onClear() }
        } else if unchanged {
            // The same stops and way of travelling the record already holds: leave it as it is (the portal's line stays).
            draw.onCancel()
        } else {
            draw.onDone(stops, profile)
        }
    }
}
