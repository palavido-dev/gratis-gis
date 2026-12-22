// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Turns the bytes a receiver sends into NMEA lines. A notification from a Bluetooth receiver holds a few dozen
/// bytes and can end anywhere, so the tail of one read is kept for the next. Line ends can be `\n` or `\r\n`; empty
/// lines are dropped. Bytes are read as ISO 8859-1, which cannot fail on binary garbage. Mirrors Android's
/// `NmeaLineAssembler`.
struct NmeaLineAssembler {
    static let maxPending = 16_384

    private var pending: [UInt8] = []
    private let maxPendingBytes: Int

    init(maxPending: Int = NmeaLineAssembler.maxPending) { maxPendingBytes = maxPending }

    /// Feed bytes; returns the complete lines they finished, in order.
    mutating func feed(_ bytes: Data) -> [String] {
        if bytes.isEmpty { return [] }
        pending.append(contentsOf: bytes)
        var lines: [String] = []
        var start = 0
        while let nl = pending[start...].firstIndex(of: 0x0A) {
            let line = Self.text(pending[start..<nl]).trimmingCharacters(in: .whitespacesAndNewlines)
            if !line.isEmpty { lines.append(line) }
            start = nl + 1
        }
        if start > 0 { pending.removeFirst(start) }
        // A port that never sends a line break would grow this forever.
        if pending.count > maxPendingBytes { pending.removeFirst(pending.count - maxPendingBytes / 4) }
        return lines
    }

    mutating func reset() { pending.removeAll() }

    private static func text(_ slice: ArraySlice<UInt8>) -> String {
        String(decoding: slice.map { UInt16($0) }, as: UTF16.self)
    }
}
