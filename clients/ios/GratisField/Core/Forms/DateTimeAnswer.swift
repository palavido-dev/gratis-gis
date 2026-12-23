// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// A date, time or date-and-time answer, split into the two pieces the question shows and put back together from a pick
/// (Android `splitDateTime` and `DateTimeQuestion`). Nothing here reads the clock unless it is given one: a question
/// holds no answer until the person picks.
enum DateTimeAnswer {
    private static let posix = Locale(identifier: "en_US_POSIX")

    private static func formatter(_ pattern: String, _ zone: TimeZone) -> DateFormatter {
        let f = DateFormatter()
        f.locale = posix
        f.calendar = Calendar(identifier: .gregorian)
        f.timeZone = zone
        f.dateFormat = pattern
        return f
    }

    /// The moment a stored answer names. A date and time is read as an offset value (what this app writes), then a value
    /// with no offset (an older answer, local wall-clock), then a bare day (that day at 00:00).
    static func moment(kind: QuestionKind, stored: String, zone: TimeZone = .current) -> Date? {
        guard kind == .dateTime else {
            return formatter(kind == .time ? "HH:mm" : "yyyy-MM-dd", zone).date(from: kind == .time ? String(stored.prefix(5)) : stored)
        }
        let iso = ISO8601DateFormatter()
        iso.formatOptions = [.withInternetDateTime]
        if let d = iso.date(from: stored) { return d }
        iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let d = iso.date(from: stored) { return d }
        for pattern in ["yyyy-MM-dd'T'HH:mm", "yyyy-MM-dd"] {
            if let d = formatter(pattern, zone).date(from: stored) { return d }
        }
        return nil
    }

    /// The day ("2026-12-21") and the time ("14:30") on the two buttons; an empty piece reads "Pick a date" or "Pick a time".
    static func parts(kind: QuestionKind, stored: String, zone: TimeZone = .current) -> (date: String, time: String) {
        switch kind {
        case .date: return (stored, "")
        case .time: return ("", String(stored.prefix(5)))
        default:
            guard !stored.isEmpty, let d = moment(kind: kind, stored: stored, zone: zone) else { return ("", "") }
            return (formatter("yyyy-MM-dd", zone).string(from: d), formatter("HH:mm", zone).string(from: d))
        }
    }

    /// The answer after the day was picked. A date and time with no time yet takes 00:00, as on Android.
    static func afterDate(kind: QuestionKind, picked: Date, stored: String, zone: TimeZone = .current) -> String {
        let day = formatter("yyyy-MM-dd", zone).string(from: picked)
        if kind == .date { return day }
        let time = parts(kind: kind, stored: stored, zone: zone).time
        return dateTime(day: day, time: time.isEmpty ? "00:00" : time, zone: zone)
    }

    /// The answer after the time was picked. A date and time with no day yet takes `today`, as on Android.
    static func afterTime(kind: QuestionKind, picked: Date, stored: String, today: Date, zone: TimeZone = .current) -> String {
        let time = formatter("HH:mm", zone).string(from: picked)
        if kind == .time { return time }
        let day = parts(kind: kind, stored: stored, zone: zone).date
        return dateTime(day: day.isEmpty ? formatter("yyyy-MM-dd", zone).string(from: today) : day, time: time, zone: zone)
    }

    /// The local wall-clock time with the zone's UTC offset, so the answer names one moment.
    private static func dateTime(day: String, time: String, zone: TimeZone) -> String {
        guard let at = formatter("yyyy-MM-dd HH:mm", zone).date(from: "\(day) \(time)") else { return "\(day)T\(time):00" }
        return formatter("yyyy-MM-dd'T'HH:mm:00xxx", zone).string(from: at)
    }
}
