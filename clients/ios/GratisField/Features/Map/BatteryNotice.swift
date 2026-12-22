// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI
import UIKit

/// The phone's charge: a percentage and whether it is on a charger (Android `BatteryReading`).
struct BatteryReading: Equatable {
    var percent: Int
    var charging: Bool

    enum Level: Equatable { case fine, low, critical }

    static let lowPercent = 20
    static let criticalPercent = 10

    /// How loudly to say it: nothing above 20%, a warning at 20%, an alarm at 10%, nothing while charging.
    var level: Level {
        if charging { return .fine }
        if percent <= Self.criticalPercent { return .critical }
        if percent <= Self.lowPercent { return .low }
        return .fine
    }

    /// From the device's level (0 to 1, negative when unknown) and state. Nil when the phone does not say.
    static func of(level: Float, state: UIDevice.BatteryState) -> BatteryReading? {
        guard level >= 0, state != .unknown else { return nil }
        return BatteryReading(percent: Int((level * 100).rounded()), charging: state == .charging || state == .full)
    }
}

/// The battery, kept up to date while the map is on screen.
@MainActor
final class BatteryMonitor: ObservableObject {
    @Published private(set) var reading: BatteryReading?
    private var tokens: [NSObjectProtocol] = []

    init() {
        let device = UIDevice.current
        device.isBatteryMonitoringEnabled = true
        update()
        for name in [UIDevice.batteryLevelDidChangeNotification, UIDevice.batteryStateDidChangeNotification] {
            tokens.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.update() }
            })
        }
    }

    deinit { tokens.forEach { NotificationCenter.default.removeObserver($0) } }

    private func update() {
        let device = UIDevice.current
        reading = BatteryReading.of(level: device.batteryLevel, state: device.batteryState)
    }
}

/// "Battery 18%. Send what you have." at 20% and 10% on the map, with an Outbox button when something is waiting.
/// A dead phone in the field loses nothing that is saved, but it strands what was never sent.
struct BatteryNotice: View {
    let reading: BatteryReading
    let waiting: Int
    let onOutbox: () -> Void

    var body: some View {
        let tone: FieldTone = reading.level == .critical ? .danger : .warn
        HStack(spacing: Spacing.s8) {
            FieldIcon(FieldIcons.battery, size: 18)
            Text(verbatim: String(format: String(localized: waiting > 0 ? "battery_notice_send" : "battery_notice"), reading.percent))
                .font(FieldFont.secondary.weight(.medium))
            if waiting > 0 {
                Button(action: onOutbox) { Text("screen_outbox").font(FieldFont.secondary.weight(.semibold)).underline() }
                    .accessibilityIdentifier("map.battery.outbox")
            }
        }
        .foregroundStyle(tone.text)
        .padding(.horizontal, Spacing.s12).padding(.vertical, Spacing.s8)
        .background(tone.fill, in: RoundedRectangle(cornerRadius: Radius.md))
        .overlay(RoundedRectangle(cornerRadius: Radius.md).stroke(tone.border, lineWidth: 1))
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("map.battery")
    }
}
