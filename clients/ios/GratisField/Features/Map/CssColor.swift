// SPDX-License-Identifier: AGPL-3.0-or-later
import UIKit

/// Reads the CSS colour strings the portal sends (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`, `rgb()`, `rgba()`
/// and a few names) into a `UIColor`. MapLibre iOS wants a `UIColor` constant for a plain colour: handing it
/// `["to-color", "<css>"]` aborts the app inside Foundation's predicate parser.
enum CssColor {
    /// The colour drawn when a string cannot be read: visible on any basemap, never a crash.
    static let fallback = UIColor(red: 0.145, green: 0.388, blue: 0.922, alpha: 1)

    /// nil when the text is not a colour this reads.
    static func parse(_ text: String) -> UIColor? {
        let s = text.trimmingCharacters(in: .whitespaces).lowercased()
        if s.hasPrefix("#") { return hex(String(s.dropFirst())) }
        if s.hasPrefix("rgb") { return functional(s) }
        if s.hasPrefix("hsl") { return hsl(s) }
        if s == "transparent" { return UIColor(red: 0, green: 0, blue: 0, alpha: 0) }
        if let v = names[s] { return rgb(v >> 16 & 255, v >> 8 & 255, v & 255, 255) }
        return nil
    }

    /// Always a colour: the parsed one, or `fallback`.
    static func colour(_ text: String) -> UIColor { parse(text) ?? fallback }

    /// The colour as the one form MapLibre core always reads: `rgba(r, g, b, a)`. Unreadable text gives the
    /// fallback, so a bad colour inside a data-driven expression can never reach the renderer.
    static func canonical(_ text: String) -> String {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        colour(text).getRed(&r, green: &g, blue: &b, alpha: &a)
        func byte(_ v: CGFloat) -> Int { Int((v * 255).rounded()) }
        let alpha = (Double(a) * 1000).rounded() / 1000
        return "rgba(\(byte(r)), \(byte(g)), \(byte(b)), \(alpha))"
    }

    private static func rgb(_ r: UInt32, _ g: UInt32, _ b: UInt32, _ a: UInt32) -> UIColor {
        UIColor(red: CGFloat(r) / 255, green: CGFloat(g) / 255, blue: CGFloat(b) / 255, alpha: CGFloat(a) / 255)
    }

    private static func hex(_ digits: String) -> UIColor? {
        guard digits.allSatisfy({ $0.isHexDigit }) else { return nil }
        let chars = Array(digits)
        func pair(_ i: Int) -> UInt32 { UInt32(String(chars[i...i + 1]), radix: 16) ?? 0 }
        func single(_ i: Int) -> UInt32 { (UInt32(String(chars[i]), radix: 16) ?? 0) * 17 }
        switch chars.count {
        case 3: return rgb(single(0), single(1), single(2), 255)
        case 4: return rgb(single(0), single(1), single(2), single(3))
        case 6: return rgb(pair(0), pair(2), pair(4), 255)
        case 8: return rgb(pair(0), pair(2), pair(4), pair(6))
        default: return nil
        }
    }

    private static func functional(_ s: String) -> UIColor? {
        guard let open = s.firstIndex(of: "("), let close = s.lastIndex(of: ")"), open < close else { return nil }
        let parts = s[s.index(after: open)..<close]
            .split(whereSeparator: { $0 == "," || $0 == " " || $0 == "/" })
            .map { String($0) }
        guard parts.count == 3 || parts.count == 4 else { return nil }
        func channel(_ p: String) -> CGFloat? {
            if p.hasSuffix("%") { return Double(p.dropLast()).map { CGFloat(min(100, max(0, $0)) / 100) } }
            return Double(p).map { CGFloat(min(255, max(0, $0)) / 255) }
        }
        func alpha(_ p: String) -> CGFloat? {
            if p.hasSuffix("%") { return Double(p.dropLast()).map { CGFloat(min(100, max(0, $0)) / 100) } }
            return Double(p).map { CGFloat(min(1, max($0, 0))) }
        }
        guard let r = channel(parts[0]), let g = channel(parts[1]), let b = channel(parts[2]) else { return nil }
        let a: CGFloat = parts.count == 4 ? (alpha(parts[3]) ?? 1) : 1
        return UIColor(red: r, green: g, blue: b, alpha: a)
    }

    /// `hsl(h s% l%)`, `hsl(h, s%, l% )` and the `hsla` forms; hue in degrees (a `deg` suffix is accepted).
    private static func hsl(_ s: String) -> UIColor? {
        guard let open = s.firstIndex(of: "("), let close = s.lastIndex(of: ")"), open < close else { return nil }
        let parts = s[s.index(after: open)..<close]
            .split(whereSeparator: { $0 == "," || $0 == " " || $0 == "/" })
            .map { String($0) }
        guard parts.count == 3 || parts.count == 4 else { return nil }
        let hueText = parts[0].hasSuffix("deg") ? String(parts[0].dropLast(3)) : parts[0]
        guard let hue = Double(hueText), parts[1].hasSuffix("%"), parts[2].hasSuffix("%"),
              let sat = Double(parts[1].dropLast()), let light = Double(parts[2].dropLast()) else { return nil }
        let h = ((hue.truncatingRemainder(dividingBy: 360)) + 360).truncatingRemainder(dividingBy: 360) / 360
        let sv = min(100, max(0, sat)) / 100, lv = min(100, max(0, light)) / 100
        var alpha = 1.0
        if parts.count == 4 {
            let t = parts[3]
            if t.hasSuffix("%") { alpha = (Double(t.dropLast()) ?? 100) / 100 } else { alpha = Double(t) ?? 1 }
        }
        let q = lv < 0.5 ? lv * (1 + sv) : lv + sv - lv * sv
        let p = 2 * lv - q
        func channel(_ tIn: Double) -> Double {
            var t = tIn
            if t < 0 { t += 1 }
            if t > 1 { t -= 1 }
            if t < 1.0 / 6 { return p + (q - p) * 6 * t }
            if t < 0.5 { return q }
            if t < 2.0 / 3 { return p + (q - p) * (2.0 / 3 - t) * 6 }
            return p
        }
        return UIColor(red: CGFloat(channel(h + 1.0 / 3)), green: CGFloat(channel(h)), blue: CGFloat(channel(h - 1.0 / 3)),
                       alpha: CGFloat(min(1, max(0, alpha))))
    }
}
