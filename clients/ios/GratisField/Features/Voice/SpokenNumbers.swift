// SPDX-License-Identifier: AGPL-3.0-or-later
import Foundation

/// Spoken and typed numbers, strictly. A phrase is a number only when it is a well formed one ("forty five",
/// "one hundred and five", "two point five", "245"). Anything else, such as "forty forty" or "three ten", is
/// not a number, so the app can ask again instead of storing a sum nobody said.
enum SpokenNumbers {
    private static let digits: [String: Int] = [
        "zero": 0, "one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6,
        "seven": 7, "eight": 8, "nine": 9,
    ]
    private static let teens: [String: Int] = [
        "ten": 10, "eleven": 11, "twelve": 12, "thirteen": 13, "fourteen": 14, "fifteen": 15,
        "sixteen": 16, "seventeen": 17, "eighteen": 18, "nineteen": 19,
    ]
    private static let tens: [String: Int] = [
        "twenty": 20, "thirty": 30, "forty": 40, "fourty": 40, "fifty": 50, "sixty": 60,
        "seventy": 70, "eighty": 80, "ninety": 90,
    ]

    /// Words a recognizer returns for a number. Meaningful only as the whole value, never inside a longer number.
    private static let homophones: [String: Int] = ["to": 2, "too": 2, "for": 4, "won": 1, "ate": 8]

    private static func isPlain(_ t: String) -> Bool {
        t.range(of: "^[0-9]+(\\.[0-9]+)?$", options: .regularExpression) != nil
    }

    private static func isWholeDigits(_ t: String) -> Bool {
        t.range(of: "^[0-9]+$", options: .regularExpression) != nil
    }

    /// A number as it reads back: whole numbers without ".0". A value too large for a 64 bit integer is written
    /// as the double it is, never converted (that would trap).
    static func shown(_ n: Double) -> String {
        if n == n.rounded(.down), let whole = Int64(exactly: n) { return String(whole) }
        return String(n)
    }

    /// True for a word that can be part of a number, for deciding whether "point" is a decimal point.
    static func isNumberWord(_ t: String) -> Bool {
        digits[t] != nil || teens[t] != nil || tens[t] != nil || t == "hundred" || t == "half" || isPlain(t)
    }

    /// Parses the whole token list as one number, or returns nil. "percent" is ignored; every other word is not a number.
    static func parse(_ rawTokens: [String]) -> Double? {
        var tokens = rawTokens.filter { $0 != "percent" }
        if tokens.isEmpty { return nil }
        var extra = 0.0
        // "two and a half", "two and half"
        if let andIdx = tokens.firstIndex(of: "and"), andIdx > 0 {
            let tail = Array(tokens.dropFirst(andIdx + 1))
            // "one hundred and five" has its own "and"; only a trailing half is the half.
            if tail == ["a", "half"] || tail == ["half"] {
                extra = 0.5
                tokens = Array(tokens.prefix(andIdx))
            }
        }
        if tokens == ["half"] || tokens == ["a", "half"] { return 0.5 }
        let result: Double
        if let pointIdx = tokens.firstIndex(where: { $0 == "point" || $0 == "dot" }) {
            let whole = Array(tokens.prefix(pointIdx))
            let frac = Array(tokens.dropFirst(pointIdx + 1))
            let wholeValue: Double
            if whole.isEmpty { wholeValue = 0 } else {
                guard let w = wholeInt(whole) else { return nil }
                wholeValue = Double(w)
            }
            if frac.isEmpty { return nil }
            var sb = ""
            for f in frac {
                if let d = digits[f] { sb += String(d) }
                else if f == "oh" { sb += "0" }
                else if f.count == 1, let c = f.first, c.isASCII, c.isNumber { sb += f }
                else { return nil }
            }
            guard let fracValue = Double("0." + sb) else { return nil }
            result = wholeValue + fracValue
        } else if tokens.count == 1, isPlain(tokens[0]), let d = Double(tokens[0]) {
            result = d
        } else if let w = wholeInt(tokens) {
            result = Double(w)
        } else {
            return nil
        }
        return result + extra
    }

    private static func wholeInt(_ tokens: [String]) -> Int? {
        if tokens.isEmpty { return nil }
        if tokens.count == 1 {
            let t = tokens[0]
            if isWholeDigits(t) { return Int(t) }
            if let h = homophones[t] { return h }
        }
        // "four five" is 45; a run of digit words is read as digits.
        if tokens.count >= 2 && tokens.allSatisfy({ digits[$0] != nil || $0 == "oh" }) {
            return Int(tokens.map { String(digits[$0] ?? 0) }.joined())
        }
        var rest = tokens
        var hundreds = 0
        if let hIdx = rest.firstIndex(of: "hundred") {
            let head = Array(rest.prefix(hIdx))
            if head == ["a"] { hundreds = 1 }
            else if head.count == 1, let d = digits[head[0]], (1...9).contains(d) { hundreds = d }
            else { return nil }
            rest = Array(rest.dropFirst(hIdx + 1))
            if rest.first == "and" { rest = Array(rest.dropFirst()) }
            if rest.isEmpty { return hundreds * 100 }
        }
        guard let tail = tailValue(rest) else { return nil }
        return hundreds * 100 + tail
    }

    /// 0 to 99 in words: a digit word, a teen, or a tens word with an optional digit 1 to 9. Nothing else.
    private static func tailValue(_ t: [String]) -> Int? {
        if t.count == 1 {
            if let d = digits[t[0]] { return d }
            if let d = teens[t[0]] { return d }
            if let d = tens[t[0]] { return d }
        }
        if t.count == 2, let a = tens[t[0]], let b = digits[t[1]], (1...9).contains(b) { return a + b }
        return nil
    }
}
