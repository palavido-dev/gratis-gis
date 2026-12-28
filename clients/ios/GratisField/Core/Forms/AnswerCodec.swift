// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Swift values to the JSON the engine expects in a `Response`, and back to text for a control. It only
/// translates shapes. A text box holding "abc" in a number question is stored as the string "abc" and the
/// engine's `form.validate` says "Expected a number."; the codec never decides that. Mirrors Android's AnswerCodec.
enum AnswerCodec {
    /// Text typed into a single-value control. Blank means no answer (nil).
    static func fromText(_ kind: QuestionKind, _ text: String) -> JSONValue? {
        let t = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.isEmpty { return nil }
        switch kind {
        case .integer:
            if let n = Int64(t) { return .number(Double(n)) }
            return .string(t)
        case .number:
            if let n = numberOrNil(t) { return .number(n) }
            return .string(t)
        default:
            return .string(text)
        }
    }

    private static func numberOrNil(_ t: String) -> Double? {
        // Swift's Double() also reads hex ("0x10") and "inf"; the Java parse the Android app uses does not.
        guard !t.lowercased().contains("x"), let d = Double(t), d.isFinite else { return nil }
        return d
    }

    /// A grid answer as it is stored: row id to that row's value (a column's value as text, or a rating as a whole number).
    /// Rows the person never touched are absent. Clearing the last row leaves `{}`, as the web does, so a grid that was
    /// answered and cleared reads the same on every surface.
    static func fromRows(_ rows: [String: JSONValue]) -> JSONValue {
        .object(rows)
    }

    /// A stored grid answer as row id to value, every key kept (also a row the form no longer has).
    static func toRows(_ value: JSONValue?) -> [String: JSONValue] {
        guard case .object(let o)? = value else { return [:] }
        return o.filter { _, v in
            if v == .null { return false }
            if case .string(let s) = v, s.isEmpty { return false }
            return true
        }
    }

    /// A number picked on a slider, a rating, a likert or an NPS scale. A whole value reads as a whole number in the
    /// answer (`4`, not `4.0`). Nil clears the answer.
    static func fromNumber(_ value: Double?) -> JSONValue? {
        guard let value, value.isFinite else { return nil }
        return .number(value)
    }

    /// A stored number answer, or nil when there is none (or it is not a number).
    static func toNumber(_ value: JSONValue?) -> Double? {
        if case .number(let n)? = value, n.isFinite { return n }
        return nil
    }

    /// A ticked consent box: `{ acknowledged: true, at }` with the moment it was ticked as an ISO instant to the
    /// millisecond, as the web stores it. Unticked is `{ acknowledged: false }`.
    static func acknowledge(_ checked: Bool, body: String? = nil, agreeLabel: String? = nil, now: Date = Date()) -> JSONValue {
        guard checked else { return .object(["acknowledged": .bool(false)]) }
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        f.timeZone = TimeZone(identifier: "UTC")
        var out: [String: JSONValue] = ["acknowledged": .bool(true), "at": .string(f.string(from: now))]
        // The words that were on screen, kept with the stamp so a later edit of the text cannot change what was agreed to.
        if let body { out["body"] = .string(body) }
        if let agreeLabel { out["agreeLabel"] = .string(agreeLabel) }
        return .object(out)
    }

    /// Whether a stored consent answer is ticked.
    static func toAcknowledged(_ value: JSONValue?) -> Bool {
        if case .object(let o)? = value, case .bool(true)? = o["acknowledged"] { return true }
        return false
    }

    /// When a stored consent answer was ticked (the stored text), or nil.
    static func acknowledgedAt(_ value: JSONValue?) -> String? {
        if case .object(let o)? = value, case .string(let at)? = o["at"] { return at }
        return nil
    }

    /// The parts of a name or an address as `{ part: text }`, the web's shape. A part left empty is left out, and no
    /// parts at all means no answer (nil).
    static func fromParts(_ parts: [String: String]) -> JSONValue? {
        let kept = parts.filter { !$0.value.isEmpty }
        return kept.isEmpty ? nil : .object(kept.mapValues { .string($0) })
    }

    /// A stored name or address as `{ part: text }`.
    static func toParts(_ value: JSONValue?) -> [String: String] {
        guard case .object(let o)? = value else { return [:] }
        var out: [String: String] = [:]
        for (k, v) in o { if case .string(let s) = v { out[k] = s } }
        return out
    }

    static func fromBoolean(_ value: Bool?) -> JSONValue? { value.map { .bool($0) } }

    static func fromChoice(_ value: String?) -> JSONValue? { value.map { .string($0) } }

    static func fromChoices(_ values: [String]) -> JSONValue? {
        values.isEmpty ? nil : .array(values.map { .string($0) })
    }

    /// Blob ids from the camera lane, in capture order.
    static func fromBlobIds(_ ids: [String]) -> JSONValue? { fromChoices(ids) }

    /// A location answer, `{ lat, lng }`. Text that is not a number is kept as typed so the engine's
    /// `form.validate` says "Expected a location." Both boxes empty means no answer (nil).
    static func geopoint(latText: String, lngText: String) -> JSONValue? {
        let lat = latText.trimmingCharacters(in: .whitespacesAndNewlines)
        let lng = lngText.trimmingCharacters(in: .whitespacesAndNewlines)
        if lat.isEmpty && lng.isEmpty { return nil }
        func part(_ t: String) -> JSONValue {
            if let d = numberOrNil(t) { return .number(d) }
            return .string(t)
        }
        return .object(["lat": part(lat), "lng": part(lng)])
    }

    /// A location answer as the text of its two boxes.
    static func geopointText(_ value: JSONValue?) -> (lat: String, lng: String) {
        guard case .object(let o)? = value else { return ("", "") }
        return (toText(o["lat"]), toText(o["lng"]))
    }

    /// `YYYY-MM-DD`.
    static func date(year: Int, month: Int, day: Int) -> JSONValue {
        .string(String(format: "%04d-%02d-%02d", year, month, day))
    }

    /// `HH:MM`.
    static func time(hour: Int, minute: Int) -> JSONValue {
        .string(String(format: "%02d:%02d", hour, minute))
    }

    /// `YYYY-MM-DDTHH:MM`, local wall-clock, no zone. The date and time picker writes an offset
    /// instead (`YYYY-MM-DDTHH:MM:00-05:00`); this form is read as local time.
    static func dateTime(date: String, time: String) -> JSONValue { .string("\(date)T\(time)") }

    static func toText(_ value: JSONValue?) -> String {
        switch value {
        case nil, .null?: return ""
        case .string(let s)?: return s
        case .bool(let b)?: return b ? "true" : "false"
        case .number(let n)?: return numberText(n)
        case .array(let items)?: return items.map { toText($0) }.joined(separator: ", ")
        case .object?: return value?.jsonString ?? ""
        }
    }

    /// 3 not 3.0, so an integer answer reads as typed.
    static func numberText(_ n: Double) -> String {
        if n == n.rounded(), abs(n) < 1e15 { return String(Int64(n)) }
        return String(n)
    }

    /// A boolean, or the text "true" / "false" (a saved answer can come back as text).
    static func toBoolean(_ value: JSONValue?) -> Bool? {
        if case .bool(let b)? = value { return b }
        if case .string(let s)? = value { return s == "true" ? true : (s == "false" ? false : nil) }
        return nil
    }

    static func toChoices(_ value: JSONValue?) -> [String] {
        guard case .array(let items)? = value else { return [] }
        return items.compactMap { $0.stringValue }
    }

    static func toBlobIds(_ value: JSONValue?) -> [String] { toChoices(value) }

    /// A photo question's answer in an edit: the descriptors the record already holds (objects), then the ids of the
    /// new files held on this device. The descriptors are kept so a required question still sees its stored photos.
    static func blobAnswer(keepingStoredFrom current: JSONValue?, ids: [String]) -> JSONValue? {
        let items = storedDescriptors(current) + ids.map { JSONValue.string($0) }
        return items.isEmpty ? nil : .array(items)
    }

    /// The descriptors of the files an answer holds on the portal (objects, in order, not the ids of new files). The
    /// list may also arrive as JSON text.
    static func storedDescriptors(_ value: JSONValue?) -> [JSONValue] {
        var list = value
        if case .string(let text)? = list { list = JSONValue.parse(text) }
        guard case .array(let all)? = list else { return [] }
        return all.filter { if case .object = $0 { return true } else { return false } }
    }

    /// The answer with its `index`th stored descriptor taken off; the new files held on this device stay. Nil when
    /// nothing is left. An index outside the stored list changes nothing.
    static func removingStored(_ value: JSONValue?, at index: Int) -> JSONValue? {
        var stored = storedDescriptors(value)
        guard stored.indices.contains(index) else { return value }
        stored.remove(at: index)
        let items = stored + toBlobIds(value).map { JSONValue.string($0) }
        return items.isEmpty ? nil : .array(items)
    }

    /// How many photos an answer already holds as stored descriptors (not new files on the device).
    static func storedCount(_ value: JSONValue?) -> Int {
        storedDescriptors(value).count
    }
}
