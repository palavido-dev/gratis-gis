// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// How often streaming drops a vertex: every so many metres or feet, every so many seconds, or both (whichever comes
/// first). Chips for the common values and a typed value for the rest. Kept on this device; applies to the next fix,
/// even mid-stream. Mirrors Android's spacing panel.
struct StreamSpacingView: View {
    @ObservedObject var model: CaptureModel
    @EnvironmentObject private var settings: AppSettings
    @State private var open = false
    @State private var custom: Kind?
    @State private var typed = ""

    private enum Kind { case distance, time }

    private static let presetsM: [Double] = [1, 3, 5, 10, 25]
    private static let presetsFt: [Double] = [3, 10, 15, 30, 100]
    private static let presetsS: [Int64] = [2, 5, 10, 30]
    private static let ftPerM = 3.28084

    private var feet: Bool { settings.streamFeet ?? Measure.isImperial(.current) }
    private var unit: String { feet ? "ft" : "m" }
    private var distanceM: Double? { model.streamPolicy.distanceM }
    private var intervalMs: Int64? { model.streamPolicy.intervalMs }
    private func toM(_ v: Double) -> Double { feet ? v / Self.ftPerM : v }
    private func fromM(_ m: Double) -> Double { feet ? m * Self.ftPerM : m }

    /// "5 s" or "1 min 30 s", whole seconds.
    static func formatSeconds(_ ms: Int64) -> String {
        let s = max(ms / 1000, 1)
        if s < 60 { return "\(s) s" }
        return s % 60 == 0 ? "\(s / 60) min" : "\(s / 60) min \(s % 60) s"
    }

    private static func num(_ v: Double) -> String {
        v == v.rounded() ? String(Int64(v)) : v.formatted(.number.precision(.fractionLength(1)))
    }

    /// Applies a spacing to the open capture and keeps it for next time.
    private func apply(distanceM: Double?, intervalMs: Int64?) {
        guard distanceM != nil || intervalMs != nil else { return }
        model.setStreamSpacing(distanceM: distanceM, intervalMs: intervalMs)
        settings.setStreamSpacing(distanceM: distanceM, intervalMs: intervalMs)
    }

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s4) {
            Button { open.toggle() } label: {
                Text(LocalizedStringKey(open ? "capture_stream_spacing_hide" : "capture_stream_spacing_show")).font(FieldFont.secondary)
            }
            .accessibilityIdentifier("capture.stream_spacing_toggle")
            if open { panel }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        // The saved spacing is what a new capture starts with.
        .onAppear { model.setStreamSpacing(distanceM: settings.streamDistanceM, intervalMs: settings.streamIntervalMs) }
    }

    @ViewBuilder
    private var panel: some View {
        let presets = feet ? Self.presetsFt : Self.presetsM
        let distIsPreset = distanceM.map { d in presets.contains { abs(toM($0) - d) < 0.01 } } ?? false
        let secs = intervalMs.map { $0 / 1000 }
        let timeIsPreset = intervalMs.map { $0 % 1000 == 0 && Self.presetsS.contains($0 / 1000) } ?? false
        VStack(alignment: .leading, spacing: Spacing.s4) {
            ChipFlow(spacing: Spacing.s8) {
                chip(Text("capture_stream_unit_m"), on: !feet, id: "capture.stream_unit_m") { settings.setStreamFeet(false) }
                chip(Text("capture_stream_unit_ft"), on: feet, id: "capture.stream_unit_ft") { settings.setStreamFeet(true) }
            }
            Text("capture_stream_spacing_distance").font(FieldFont.caption).foregroundStyle(Contour.muted)
            ChipFlow(spacing: Spacing.s8) {
                // Distance off leaves time as the only rule, so it needs one.
                chip(Text("capture_stream_spacing_off"), on: distanceM == nil, id: "capture.stream_dist_off") {
                    apply(distanceM: nil, intervalMs: intervalMs ?? 5_000)
                }
                ForEach(presets, id: \.self) { v in
                    chip(Text(verbatim: "\(Self.num(v)) \(unit)"), on: distanceM.map { abs(toM(v) - $0) < 0.01 } ?? false,
                         id: "capture.stream_dist_\(Self.num(v))") { apply(distanceM: toM(v), intervalMs: intervalMs) }
                }
                chip(distanceM != nil && !distIsPreset ? Text(verbatim: "\(Self.num(fromM(distanceM ?? 0))) \(unit)") : Text("capture_stream_spacing_custom"),
                     on: distanceM != nil && !distIsPreset, id: "capture.stream_dist_custom") { startCustom(.distance) }
            }
            Text("capture_stream_spacing_time").font(FieldFont.caption).foregroundStyle(Contour.muted)
            ChipFlow(spacing: Spacing.s8) {
                chip(Text("capture_stream_spacing_off"), on: intervalMs == nil, id: "capture.stream_time_off") {
                    apply(distanceM: distanceM ?? StreamPolicy.defaultDistanceM, intervalMs: nil)
                }
                ForEach(Self.presetsS, id: \.self) { v in
                    chip(Text(verbatim: "\(v) s"), on: secs == v && intervalMs.map { $0 % 1000 == 0 } ?? false,
                         id: "capture.stream_time_\(v)") { apply(distanceM: distanceM, intervalMs: v * 1000) }
                }
                chip(intervalMs != nil && !timeIsPreset ? Text(verbatim: Self.formatSeconds(intervalMs ?? 0)) : Text("capture_stream_spacing_custom"),
                     on: intervalMs != nil && !timeIsPreset, id: "capture.stream_time_custom") { startCustom(.time) }
            }
            if let kind = custom { customField(kind) }
        }
    }

    private func startCustom(_ kind: Kind) {
        typed = ""
        custom = kind
    }

    private func customField(_ kind: Kind) -> some View {
        HStack(spacing: Spacing.s8) {
            Text(LocalizedStringKey(kind == .distance ? "capture_stream_custom_distance" : "capture_stream_custom_time")).font(FieldFont.caption)
            TextField("", text: $typed)
                .keyboardType(.decimalPad).textFieldStyle(.roundedBorder).frame(maxWidth: 100)
                .accessibilityIdentifier("capture.stream_custom_value")
            Text(verbatim: kind == .distance ? unit : "s").font(FieldFont.caption)
            Button("capture_stream_ok") { commit(kind) }
                .disabled(parsed == nil).accessibilityIdentifier("capture.stream_custom_ok")
            Button("capture_cancel") { custom = nil }
        }
    }

    private var parsed: Double? {
        guard let v = Double(typed.replacingOccurrences(of: ",", with: ".")), v > 0 else { return nil }
        return v
    }

    private func commit(_ kind: Kind) {
        guard let v = parsed else { return }
        // Distance floor 0.1 m, time floor 1 s: below that every fix is a vertex.
        switch kind {
        case .distance: apply(distanceM: max(toM(v), 0.1), intervalMs: intervalMs)
        case .time: apply(distanceM: distanceM, intervalMs: max(Int64(v * 1000), 1000))
        }
        custom = nil
    }

    private func chip(_ label: Text, on: Bool, id: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            label.font(FieldFont.secondary).lineLimit(1)
                .foregroundStyle(on ? Contour.surface1 : Contour.ink)
                .padding(.horizontal, Spacing.s12).frame(minHeight: 36)
                .background(Capsule().fill(on ? Contour.ink : Contour.surface2))
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(on ? .isSelected : [])
        .accessibilityIdentifier(id)
    }
}
