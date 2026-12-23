// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What a batch of NMEA lines made of.
struct DecodeResult: Equatable {
    var fixes: [ReceiverFix]
    /// GGA lines that held no fix (quality 0): connected, but no sky.
    var noFix: Int
    /// Lines dropped for a bad checksum.
    var rejected: Int
}

/// Reads NMEA lines into fixes. The one implementation runs the shared parser in the engine bundle.
@MainActor
protocol NmeaDecoding: AnyObject {
    func decode(_ lines: [String], nowMs: Int64) async throws -> DecodeResult
    /// Forget what earlier lines said (a new connection).
    func reset()
}

/// Calls `gnss.parse` in the field engine, so the phone reads receiver output with the very code the web client and
/// Android do. Each call is stateless in the engine; the parser state it returns (the latest GSA, GST and RMC
/// values) is carried here between batches.
@MainActor
final class EngineNmeaDecoder: NmeaDecoding {
    private let engine: FieldEngine
    private var state: JSONValue = .null

    init(engine: FieldEngine) { self.engine = engine }

    func reset() { state = .null }

    func decode(_ lines: [String], nowMs: Int64) async throws -> DecodeResult {
        if lines.isEmpty { return DecodeResult(fixes: [], noFix: 0, rejected: 0) }
        let args = JSONValue.object([
            "lines": .array(lines.map { .string($0) }),
            "state": state,
            "nowMs": .number(Double(nowMs)),
        ])
        let result = try await engine.callJSON("gnss.parse", args)
        state = result["state"] ?? .null
        var fixes: [ReceiverFix] = []
        if case .array(let items)? = result["fixes"] { fixes = items.compactMap { ReceiverFix(json: $0) } }
        return DecodeResult(fixes: fixes, noFix: Int(result["noFix"]?.doubleValue ?? 0), rejected: Int(result["rejected"]?.doubleValue ?? 0))
    }
}
