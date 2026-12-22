// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import Foundation

/// What the Location and instruments screen reads: the merged position and the permission, and the claim on the
/// receiver that lasts while the screen is up. The map underneath has stopped watching; this screen watches while it
/// is open. Mirrors the state handling in Android's `LocationInstrumentsScreen`.
@MainActor
final class InstrumentsModel: ObservableObject {
    @Published private(set) var state = InstrumentsState()
    @Published private(set) var permission: LocationPermission

    private let source: InstrumentsSource
    private var bag = Set<AnyCancellable>()
    private var holds: [LocationHold] = []

    init(source: InstrumentsSource) {
        self.source = source
        permission = source.permission
        source.instrumentsState.sink { [weak self] in self?.state = $0 }.store(in: &bag)
        // The permission changes with the system prompt; the fix stream is the cheap signal that something moved.
        source.fixes.sink { [weak self] _ in
            guard let self else { return }
            self.permission = self.source.permission
        }.store(in: &bag)
    }

    /// Start watching, fast. Safe to call twice.
    func appear() {
        guard holds.isEmpty else { return }
        holds = [source.hold(), source.requestFastUpdates()]
        permission = source.permission
    }

    func disappear() {
        holds.forEach { $0.release() }
        holds = []
    }

    var receiver: ReceiverInfo? { state.receiver }
}

/// The numbers the screen prints, as Android's `fmt`: two decimals under ten with trailing zeros dropped, else none,
/// in the person's own number format.
enum InstrumentsFormat {
    static func number(_ v: Double) -> String {
        v < 10
            ? v.formatted(.number.precision(.fractionLength(0...2)))
            : v.formatted(.number.precision(.fractionLength(0)))
    }

    /// "850 m", "1.2 km": what the track notification and the screen say (Android `formatDistance`).
    static func distance(_ metres: Double) -> String {
        metres < 1000
            ? "\(Int(metres)) m"
            : "\((metres / 1000).formatted(.number.precision(.fractionLength(1)))) km"
    }

    /// "Bluetooth · RTK fixed · 14 satellites · ±0.02 m": the receiver's summary line (design 1k).
    static func receiverSummary(_ info: ReceiverInfo, accuracyM: Double?, satellites: Int?) -> String {
        var parts = [connectionLabel(info.connection)]
        if let key = FixTypes.labelKey(info.fixType) { parts.append(String(localized: String.LocalizationValue(key))) }
        if let satellites { parts.append(String(format: String(localized: "loc_satellites"), satellites)) }
        if let accuracyM { parts.append(accuracy(accuracyM)) }
        return parts.joined(separator: " · ")
    }

    static func accuracy(_ m: Double) -> String { String(format: String(localized: "loc_accuracy"), number(m)) }

    static func connectionLabel(_ c: ReceiverConnection) -> String {
        c == .usb ? String(localized: "loc_connection_usb") : String(localized: "loc_connection_bluetooth")
    }
}
