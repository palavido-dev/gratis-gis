// SPDX-License-Identifier: AGPL-3.0-or-later
import Combine
import Foundation

/// How an external receiver reaches the phone. iOS has Bluetooth only (no USB serial); `usb` is here so the names
/// match Android's `ReceiverInfo.connection`.
enum ReceiverConnection: String, Equatable, Codable {
    case bluetooth
    case usb
}

/// What the Location screen says about an external receiver: its name, how it is connected, the GGA fix quality code
/// and the dilution figures. Mirrors Android's `ReceiverInfo`.
struct ReceiverInfo: Equatable {
    var name: String
    var connection: ReceiverConnection
    /// GGA fix quality code; 0 means connected but no fix yet.
    var fixType: Int = 0
    var hdop: Double?
    var pdop: Double?
    var correctionAgeS: Double?
}

/// Everything the Location screen reads about the position, in one value so it never shows half of an update.
/// Mirrors Android's `LocationState` plus the receiver link line.
struct InstrumentsState: Equatable {
    /// The merged position: the receiver's when it is flowing, the phone's otherwise.
    var fix: GpsFix?
    /// The external receiver the fix came from, nil when it is the phone's own GPS.
    var receiver: ReceiverInfo?
    /// Satellites in the solution. Only an external receiver reports it: iOS gives the app no satellite data from
    /// the phone's own GPS.
    var satellitesUsed: Int?
    /// One line about the receiver link ("Connecting to X", "X is connected but has no position yet", "Could not
    /// reach X ..."), already in words. Nil when there is nothing to say.
    var linkLine: String?
    /// True while a receiver is chosen but not sending a position, so the phone's GPS is standing in.
    var phoneFallback = false
}

/// The position as the Location screen needs it. The phone's own receiver (`LocationService`) is one source; the
/// Bluetooth receiver slice wraps it in a merged source that is the other. Mirrors Android's `LocationSource`.
@MainActor
protocol InstrumentsSource: FixSource {
    /// The current state, and every change of it.
    var instrumentsState: AnyPublisher<InstrumentsState, Never> { get }
    /// Watch until the returned hold is released.
    func hold() -> LocationHold
    /// Ask for the fastest, most precise updates until released.
    func requestFastUpdates() -> LocationHold
}

extension LocationService: InstrumentsSource {
    var instrumentsState: AnyPublisher<InstrumentsState, Never> {
        guard let external else { return $fix.map { InstrumentsState(fix: $0) }.eraseToAnyPublisher() }
        return Publishers.CombineLatest3($fix, $receiver, external.$link)
            .map { fix, receiver, link in
                InstrumentsState(fix: fix, receiver: receiver, satellitesUsed: receiver == nil ? nil : fix?.satellitesUsed,
                                 linkLine: link.line, phoneFallback: !link.isIdle && receiver == nil)
            }
            .eraseToAnyPublisher()
    }
}

/// The label for a GGA fix quality code, the same words as Android's `FixTypes` and the web's FIX_TYPES.
enum FixTypes {
    /// The string key a person reads on the Location screen, or nil for a code without one.
    static func labelKey(_ code: Int) -> String? {
        switch code {
        case 1: return "fix_gps"
        case 2: return "fix_dgps"
        case 3: return "fix_pps"
        case 4: return "fix_rtk_fixed"
        case 5: return "fix_rtk_float"
        case 6: return "fix_estimated"
        case 7: return "fix_manual"
        case 8: return "fix_simulation"
        default: return nil
        }
    }

    /// The English label stored with a fix (data, not display).
    static func label(_ code: Int) -> String? {
        switch code {
        case 1: return "GPS"
        case 2: return "DGPS"
        case 3: return "PPS"
        case 4: return "RTK fixed"
        case 5: return "RTK float"
        case 6: return "Estimated"
        case 7: return "Manual"
        case 8: return "Simulation"
        default: return nil
        }
    }
}
