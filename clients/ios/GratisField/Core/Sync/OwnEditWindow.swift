// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// What the own-edit window says about one feature (Android `EditWindow`).
enum EditWindow: Equatable {
    /// No window applies to this person, or nothing is known: editing is offered as usual.
    case unlimited
    /// The window has closed (or never opens: someone else's record). The server would refuse.
    case closed
    /// Milliseconds left, by this device's clock. The server's clock decides when it is sent.
    case open(Int64)
}

/// The own-edit window of a data collection, read the way the server states it. The server enforces it from its own
/// clock; this only decides what the sheet offers, so a person is not led into an edit that is refused when it syncs.
/// Port of Android's `OwnEditWindow`; keep the two in step.
///
/// - A read that carried `x-data-collection-id` marks each feature with `_edit_window_remaining_ms` for a caller
///   limited to their own rows. 0 means closed (or not theirs). A positive value only says the caller is limited; it
///   is stale by now, so the time left is worked out from `_created_at`.
/// - The delta feed has no such key but carries `_created_at`. There the window applies only when the layer itself
///   limits to own rows.
enum OwnEditWindow {
    /// No window set: a collector may change their own records at any time.
    static let unlimited = "unlimited"
    private static let remainingKey = "_edit_window_remaining_ms"

    /// The collection's stored duration: absent is unlimited, null is "never" (nil), unreadable is unlimited.
    static func windowOf(_ collectionData: JSONValue?) -> String? {
        guard let raw = collectionData?["ownEditWindow"] else { return unlimited }
        if case .null = raw { return nil }
        guard case .string(let text) = raw else { return unlimited }
        return end(from: Date(timeIntervalSince1970: 0), text) != nil ? text : unlimited
    }

    static func of(properties: [String: JSONValue], window: String?, layerLimitsToOwnRows: Bool, now: Date, userId: String? = nil) -> EditWindow {
        var marked: Double?
        if case .number(let n)? = properties[remainingKey] { marked = n }
        if marked == 0 { return .closed }
        let limited = marked != nil || layerLimitsToOwnRows
        if !limited { return .unlimited }
        // As the server does for a limited caller: a record somebody else created has no time left.
        if marked == nil, case .string(let creator)? = properties["_created_by"], let userId, creator != userId { return .closed }
        guard let window else { return .closed }
        if window == unlimited { return .unlimited }
        var created: Date?
        if case .string(let text)? = properties["_created_at"] { created = SubmissionRecord.stampDate(text) }
        // The server fails closed on a record with no creation time. A marked one has already been judged open by the
        // server, so only an unmarked one is closed here.
        guard let created else { return marked == nil ? .closed : .unlimited }
        guard let end = end(from: created, window) else { return .unlimited }
        let left = Int64((end.timeIntervalSince1970 - now.timeIntervalSince1970) * 1000)
        return left <= 0 ? .closed : .open(left)
    }

    private static let pattern = try? NSRegularExpression(
        pattern: "^P(?=\\d|T\\d)(?:(\\d+)Y)?(?:(\\d+)M)?(?:(\\d+)W)?(?:(\\d+)D)?(?:T(?=\\d)(?:(\\d+)H)?(?:(\\d+)M)?(?:(\\d+)S)?)?$")

    /// The instant an ISO 8601 duration ends from `start` (UTC calendar maths, as the server does), or nil if it is not one.
    static func end(from start: Date, _ text: String) -> Date? {
        guard let pattern, let match = pattern.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) else { return nil }
        func n(_ i: Int) -> Int {
            guard let r = Range(match.range(at: i), in: text) else { return 0 }
            return Int(text[r]) ?? 0
        }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = TimeZone(identifier: "UTC") ?? .gmt
        var parts = DateComponents()
        parts.year = n(1)
        parts.month = n(2)
        parts.day = n(3) * 7 + n(4)
        parts.hour = n(5)
        parts.minute = n(6)
        parts.second = n(7)
        return calendar.date(byAdding: parts, to: start)
    }
}
