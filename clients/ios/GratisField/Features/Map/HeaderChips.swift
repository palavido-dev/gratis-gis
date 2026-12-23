// SPDX-License-Identifier: AGPL-3.0-or-later
import SwiftUI

/// The map header's chips for the send queue, as Android's `HeaderChips` (MapChrome.kt): "Sync 3" while online or
/// "3 queued" offline for what waits, a red "1 refused" for what the portal turned down, and Offline itself.
/// Offline is spelled out when it is the only chip. On a phone, offline with records waiting folds into one amber chip
/// (wifi-off and the count, read as "Offline, 3 queued") so Back, the title and More always fit. Each queue chip opens
/// the Outbox. Nothing shows for a clear queue while online.
struct HeaderQueueChips: View {
    let waiting: Int
    let refused: Int
    let online: Bool
    let open: () -> Void
    @Environment(\.horizontalSizeClass) private var sizeClass

    private var compact: Bool { sizeClass == .compact }

    var body: some View {
        let merged = !online && compact && waiting > 0
        if !online && !merged {
            // Alone, Offline is spelled out: it is the one status to read at a glance in sun.
            StatusChip(text: "map_offline", tone: .warn, icon: FieldIcons.wifiOff,
                       iconOnly: compact && (waiting > 0 || refused > 0))
                .accessibilityIdentifier("map.status.offline")
        }
        if waiting > 0 {
            let text = online
                ? String(format: String(localized: "map_chip_sync"), waiting)
                : String.localizedStringWithFormat(NSLocalizedString("map_chip_queued", comment: ""), waiting)
            let spoken = merged ? String(localized: "map_offline") + ", " + text : text
            Button(action: open) {
                StatusChip(text: "", tone: online || merged ? .warn : .neutral,
                           icon: merged ? FieldIcons.wifiOff : FieldIcons.cloudUpload,
                           iconOnly: false, verbatim: compact ? String(waiting) : text)
                    .frame(minHeight: Spacing.touchTarget)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(verbatim: spoken))
            .accessibilityIdentifier("map.queue")
        }
        if refused > 0 {
            let text = String.localizedStringWithFormat(NSLocalizedString("map_chip_refused", comment: ""), refused)
            Button(action: open) {
                StatusChip(text: "", tone: .danger, icon: FieldIcons.alertTriangle, iconOnly: false,
                           verbatim: compact ? String(refused) : text)
                    .frame(minHeight: Spacing.touchTarget)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(Text(verbatim: text))
            .accessibilityIdentifier("map.refused")
        }
    }
}
