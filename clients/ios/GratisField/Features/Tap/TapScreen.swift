// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// Tap mode: the owner's tap buttons as big buttons, a status line, and the records just made. One tap saves one point at
/// the current GPS fix with the button's presets. The phone's position stays on while this is open.
struct TapScreen: View {
    @StateObject var model: TapModel
    @ObservedObject var location: LocationService
    let title: String
    @State private var hold: LocationHold?

    var body: some View {
        VStack(alignment: .leading, spacing: Spacing.s12) {
            Text(verbatim: fixText).font(FieldFont.label).foregroundStyle(Contour.muted)
                .accessibilityIdentifier("tap.fix")
            if let message = model.message {
                Text(verbatim: message).font(FieldFont.secondary).foregroundStyle(Contour.danger)
                    .accessibilityIdentifier("tap.message")
            }
            if let c = model.confirming {
                VStack(alignment: .leading, spacing: Spacing.s8) {
                    Text(verbatim: String(format: String(localized: "tap_confirm_title"), c.label))
                        .font(FieldFont.label).foregroundStyle(Contour.ink)
                    if let acc = c.accuracyM {
                        Text(verbatim: String(format: String(localized: "tap_fix_accuracy"), Int(acc)))
                            .font(FieldFont.secondary).foregroundStyle(Contour.muted)
                    }
                    if c.belowRequirement {
                        Text("tap_recent_flagged").font(FieldFont.secondary).foregroundStyle(Contour.danger)
                    }
                    HStack(spacing: Spacing.s8) {
                        Button { model.confirmSave() } label: { Text("tap_confirm_save") }
                            .buttonStyle(.borderedProminent).disabled(model.busy)
                            .accessibilityIdentifier("tap.confirm.save")
                        Button { model.confirmDiscard() } label: { Text("tap_confirm_discard") }
                            .buttonStyle(.bordered)
                            .accessibilityIdentifier("tap.confirm.discard")
                    }
                }
                .padding(Spacing.s12)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(Contour.surface1)
                .accessibilityIdentifier("tap.confirm")
            }
            if model.loaded && model.buttons.isEmpty {
                Text("tap_no_buttons").font(FieldFont.body).foregroundStyle(Contour.muted)
                    .accessibilityIdentifier("tap.empty")
            }
            ScrollView {
                VStack(spacing: Spacing.s12) {
                    ForEach(model.buttons) { b in
                        Button { model.tap(b) } label: {
                            VStack(spacing: Spacing.s4) {
                                Text(verbatim: b.label).font(.title2.weight(.semibold))
                                if model.noAdd.contains(b.id) { Text("tap_no_add").font(FieldFont.body) }
                            }
                            .frame(maxWidth: .infinity, minHeight: b.large ? 144 : 72)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(Self.color(b.color))
                        .foregroundStyle(Self.textColor(b.color))
                        .disabled(model.busy || model.confirming != nil || model.noAdd.contains(b.id))
                        .accessibilityIdentifier("tap.button.\(b.id)")
                    }
                }
            }
            if !model.recent.isEmpty {
                Text("tap_recent").font(FieldFont.label).foregroundStyle(Contour.ink)
                VStack(spacing: Spacing.s8) {
                    ForEach(model.recent.prefix(4)) { c in
                        HStack {
                            Text(verbatim: c.label).font(FieldFont.body).foregroundStyle(Contour.ink)
                            Spacer()
                            Text(verbatim: recentDetail(c)).font(FieldFont.caption).foregroundStyle(Contour.muted)
                        }
                    }
                }
                .padding(Spacing.s12)
                .background(Contour.surface1)
                .accessibilityIdentifier("tap.recent")
            }
        }
        .padding(Spacing.gutter)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(Contour.surface0)
        .fieldScreen(title: title)
        .task { await model.load() }
        .onAppear {
            location.requestPermission()
            hold = location.hold()
        }
        .onDisappear { hold?.release(); hold = nil }
        .accessibilityIdentifier("tap.screen")
    }

    private var fixText: String {
        guard let fix = location.fix else { return String(localized: "tap_waiting_for_fix") }
        if let acc = fix.accuracyM { return String(format: String(localized: "tap_fix_accuracy"), Int(acc)) }
        return String(localized: "tap_fix_ready")
    }

    private func recentDetail(_ c: TapCaptured) -> String {
        var parts: [String] = []
        if let acc = c.accuracyM { parts.append(String(format: String(localized: "tap_recent_accuracy"), Int(acc))) }
        if c.belowRequirement { parts.append(String(localized: "tap_recent_flagged")) }
        return parts.joined(separator: " ")
    }

    /// Black or white, whichever reads better on the button's color (the app's accent text when it has none).
    private static func textColor(_ hex: String?) -> Color {
        guard let hex, hex.count == 7, let v = UInt32(hex.dropFirst(), radix: 16) else { return Contour.accentInk }
        let r = Double((v >> 16) & 0xFF) / 255, g = Double((v >> 8) & 0xFF) / 255, b = Double(v & 0xFF) / 255
        return 0.299 * r + 0.587 * g + 0.114 * b > 0.6 ? .black : .white
    }

    /// The owner's `#rrggbb`, or the app's accent.
    private static func color(_ hex: String?) -> Color {
        guard let hex, hex.count == 7, let v = UInt32(hex.dropFirst(), radix: 16) else { return Contour.accent }
        return Color(red: Double((v >> 16) & 0xFF) / 255, green: Double((v >> 8) & 0xFF) / 255, blue: Double(v & 0xFF) / 255)
    }
}
