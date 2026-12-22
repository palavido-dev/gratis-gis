// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI
import UIKit

/// The receivers to choose from, below the track log. Mirrors the card in Android's `LocationInstrumentsScreen`, with
/// the one difference the platform forces: iOS has no list of paired Bluetooth devices and no USB serial, so the
/// person searches for a Bluetooth LE receiver instead of reading a paired list.
struct ReceiversCard: View {
    @ObservedObject var source: ExternalGnssSource
    @StateObject private var scanner = BleReceiverScanner()
    @State private var searched = false

    private var choice: ReceiverChoice? { source.choice }
    /// The picked receiver stays on the list when it is out of range, so it can be stopped from here.
    private var options: [ReceiverChoice] {
        var all = scanner.found
        if let choice, !all.contains(where: { $0.address == choice.address }) { all.insert(choice, at: 0) }
        return all
    }

    var body: some View {
        InstrumentsCard(tint: nil, id: "instruments.receivers") {
            Text("loc_receivers_title").font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
            Text("loc_receivers_help_ble").font(FieldFont.caption).foregroundStyle(Contour.muted)
            if scanner.state == .denied || BleSerial.denied {
                Text("link_ble_permission").font(FieldFont.caption).foregroundStyle(Contour.danger)
                Button(action: openSettings) { Text("loc_bluetooth_allow") }
                    .frame(minHeight: 44).accessibilityIdentifier("instruments.bluetooth_allow")
            }
            if scanner.state == .off {
                Text("link_bt_off").font(FieldFont.caption).foregroundStyle(Contour.danger)
            }
            if options.isEmpty && searched && scanner.state != .scanning {
                Text("loc_none_found_ble").font(FieldFont.secondary).foregroundStyle(Contour.ink)
                    .padding(.vertical, Spacing.s8)
            }
            ForEach(options, id: \.address) { option in
                HStack {
                    VStack(alignment: .leading, spacing: 0) {
                        Text(verbatim: option.name).font(FieldFont.rowTitle).foregroundStyle(Contour.ink)
                        Text(verbatim: InstrumentsFormat.connectionLabel(option.kind))
                            .font(FieldFont.caption).foregroundStyle(Contour.muted)
                    }
                    Spacer()
                    if choice?.address == option.address {
                        Text("loc_in_use").font(FieldFont.label).foregroundStyle(Contour.success)
                    } else {
                        Button(action: { source.select(option) }) { Text("loc_use") }
                            .frame(minHeight: 44).accessibilityIdentifier("instruments.use")
                    }
                }
            }
            HStack {
                Button(action: search) { Text("loc_scan") }
                    .frame(minHeight: 44).accessibilityIdentifier("instruments.scan")
                if scanner.state == .scanning { ProgressView().padding(.leading, Spacing.s8) }
                Spacer()
                if let choice {
                    Button(action: { source.select(nil) }) {
                        Text(String(format: String(localized: "loc_stop_using"), choice.name))
                    }
                    .frame(minHeight: 44).accessibilityIdentifier("instruments.stop_using")
                }
            }
            Text("loc_untested").font(FieldFont.caption).foregroundStyle(Contour.muted)
        }
        .onDisappear { scanner.stop() }
    }

    private func search() {
        searched = true
        scanner.start()
        // A search that never ends keeps the radio busy; ten seconds is plenty to hear a receiver advertise.
        Task {
            try? await Task.sleep(nanoseconds: 10_000_000_000)
            scanner.stop()
        }
    }

    private func openSettings() {
        if let url = URL(string: UIApplication.openSettingsURLString) { UIApplication.shared.open(url) }
    }
}
